import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing";
import { testSettings } from "@opengeni/testing/settings";
import { sql } from "drizzle-orm";
import {
  buildConnectionTokenResolver,
  createConnection,
  createDb,
  encryptEnvironmentValue,
  loadConnectionCredentialForBroker,
  recordConnectionTokenRefresh,
  recordConnectionUsed,
  setConnectionStatus,
  withDatabaseStatementTimeout,
  type ConnectionBrokerDeps,
  type ConnectionCredentialForBroker,
  type DbClient,
} from "../src/index";
import {
  ConnectionRefreshInterruptedError,
  type ConnectionRefreshLease,
  withConnectionRefreshLease,
} from "../src/connection-refresh-lease";
import {
  ConnectionRefreshHttpError,
  ConnectionRefreshUnansweredError,
  refreshOAuthConnectionCredential,
} from "../src/connection-token-resolver/oauth-refresh";

let shared: SharedTestDatabase | null = null;
let one: DbClient;
let two: DbClient;

const rawKey = randomBytes(32).toString("base64");
const settings = testSettings({ environmentsEncryptionKey: rawKey }) as Settings;
const key = environmentsEncryptionKeyBytes(settings)!;
const enc = (value: Record<string, unknown>) => encryptEnvironmentValue(key, JSON.stringify(value));

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("connection-refresh-lease");
  if (!shared) return;
  // Two processes, each with a single pooled connection: a refresh that keeps
  // one while the provider answers would starve every other query.
  one = createDb(shared.appUrl, { max: 1 });
  two = createDb(shared.appUrl, { max: 1 });
}, 180_000);

afterAll(async () => {
  await one?.close();
  await two?.close();
  await shared?.release();
});

async function fixture(refreshToken = "refresh-1") {
  const admin = shared!.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('acct') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'ws') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const ids = { accountId: account!.id, workspaceId: workspace!.id };
  const connection = await createConnection(one.db, {
    ...ids,
    providerDomain: "oauth.example.com",
    kind: "oauth2",
    credentialEncrypted: enc({ access_token: "access-1", refresh_token: refreshToken }),
    expiresAt: new Date(Date.now() - 1_000),
    grantedScopes: ["read"],
  });
  const load = async () =>
    (await loadConnectionCredentialForBroker(one.db, settings, {
      workspaceId: ids.workspaceId,
      connectionId: connection.id,
      providerDomain: "oauth.example.com",
    })) as ConnectionCredentialForBroker;
  return { ...ids, id: connection.id, load };
}

const record =
  (client: DbClient, cred: ConnectionCredentialForBroker) =>
  (lease: ConnectionRefreshLease | undefined, next: string) =>
    recordConnectionTokenRefresh(client.db, {
      id: cred.id,
      version: cred.version,
      workspaceId: cred.workspaceId,
      credentialEncrypted: enc({ access_token: `access-${next}`, refresh_token: next }),
      expiresAt: new Date(Date.now() + 3_600_000),
      lastRefreshAt: new Date(),
      refreshTokenReused: cred.credential.refresh_token === next,
      ...(lease ? { lease } : {}),
    });

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** The process that claimed died: its lease is unsettled and has run out. */
async function abandon(cred: ConnectionCredentialForBroker): Promise<ConnectionRefreshLease> {
  const sending = gate();
  const claimed = gate();
  let lease: ConnectionRefreshLease | undefined;
  void withConnectionRefreshLease(one.db, cred, {
    exchange: async () => {
      claimed.open();
      await sending.opened;
    },
    record: async (held) => void (lease = held),
  });
  await claimed.opened;
  const [row] = await shared!.admin<{ owner: string; generation: string }[]>`
    update connections set refresh_lease_expires_at = now() - interval '1 second'
    where id = ${cred.id}
    returning refresh_lease_owner as owner, refresh_lease_generation as generation`;
  sending.open();
  await Bun.sleep(0);
  expect(lease).toBeDefined();
  return { owner: row!.owner, generation: Number(row!.generation) };
}

function resolver(client: DbClient, refresh: ConnectionBrokerDeps["refresh"], told: string[] = []) {
  return buildConnectionTokenResolver(
    client.db,
    settings,
    {
      loadCredential: loadConnectionCredentialForBroker,
      recordRefresh: recordConnectionTokenRefresh,
      recordUsed: recordConnectionUsed,
      setStatus: setConnectionStatus,
      refresh,
      encrypt: encryptEnvironmentValue,
      keyBytes: environmentsEncryptionKeyBytes,
      now: () => new Date(),
    },
    { onConnectionNeedsReauth: (broken) => void told.push(broken.connectionId) },
  );
}

const use = (row: { workspaceId: string; id: string }) => ({
  workspaceId: row.workspaceId,
  serverId: "fixture",
  destinationUrl: "https://oauth.example.com/mcp",
  connectionRef: {
    providerDomain: "oauth.example.com",
    kind: "oauth2" as const,
    connectionId: row.id,
  },
});

describe("connection refresh lease", () => {
  test("holds no database connection or transaction while the provider answers", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    let duringCall: unknown;
    const outcome = await withConnectionRefreshLease(one.db, cred, {
      exchange: async () => {
        // The pool's only connection is free, and the claim is committed.
        duringCall = await withDatabaseStatementTimeout(one.db, 2_000, async (tx) =>
          tx.execute(sql`select 1 as free`),
        );
        const [open] = await shared!.admin<{ transactions: number }[]>`
          select count(*)::int as transactions from pg_stat_activity
          where datname = current_database() and state like 'idle in transaction%'`;
        expect(open!.transactions).toBe(0);
        return "refresh-2";
      },
      record: record(one, cred),
    });
    expect(duringCall).toBeDefined();
    expect(outcome).toEqual({ status: "completed", value: true });
    const [saved] = await shared.admin`
      select refresh_lease_owner, refresh_lease_expires_at, refresh_lease_credential_digest,
        refresh_lease_generation::int as generation, refresh_token_reused
      from connections where id = ${row.id}`;
    expect(saved).toEqual({
      refresh_lease_owner: null,
      refresh_lease_expires_at: null,
      refresh_lease_credential_digest: null,
      generation: 1,
      refresh_token_reused: false,
    });
  });

  test("another process waits without a connection and never sends the same token", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    const provider = gate();
    const started = gate();
    const first = withConnectionRefreshLease(one.db, cred, {
      exchange: async () => {
        started.open();
        await provider.opened;
        return "refresh-2";
      },
      record: record(one, cred),
    });
    await started.opened;
    let sent = 0;
    const second = withConnectionRefreshLease(two.db, cred, {
      exchange: async () => {
        sent += 1;
        return "refresh-2b";
      },
      record: record(two, cred),
    });
    await Bun.sleep(300);
    // The waiter's only connection serves other work meanwhile.
    await withDatabaseStatementTimeout(two.db, 2_000, async (tx) => tx.execute(sql`select 1`));
    provider.open();
    expect(await first).toEqual({ status: "completed", value: true });
    expect(await second).toEqual({ status: "changed" });
    expect(sent).toBe(0);
    expect((await row.load()).credential.refresh_token).toBe("refresh-2");
  });

  test("a refresh interrupted by a dead process is never sent again; the person is told once", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    const lease = await abandon(cred);
    let sent = 0;
    const told: string[] = [];
    const resolve = resolver(
      two,
      async () => {
        sent += 1;
        throw new Error("sent twice");
      },
      told,
    );
    expect(await resolve(use(row))).toMatchObject({
      status: "auth_needed",
      reason: "refresh_failed",
    });
    expect(await resolve(use(row))).toMatchObject({ status: "auth_needed" });
    expect(sent).toBe(0);
    expect(told).toEqual([row.id]);
    expect(await row.load()).toMatchObject({
      status: "needs_reauth",
      lastError: new ConnectionRefreshInterruptedError().message,
    });
    // The claimant was alive after all: its lease no longer counts.
    expect(await record(one, cred)(lease, "refresh-late")).toBe(false);
  });

  test("a provider that keeps its refresh token is asked again after a dead process", async () => {
    if (!shared) return;
    const row = await fixture();
    const first = await row.load();
    await withConnectionRefreshLease(one.db, first, {
      exchange: async () => "refresh-1",
      record: record(one, first),
    });
    const cred = await row.load();
    await abandon(cred);
    const outcome = await withConnectionRefreshLease(two.db, cred, {
      exchange: async () => "refresh-1",
      record: record(two, cred),
    });
    expect(outcome).toEqual({ status: "completed", value: true });
  });

  test("a new sign-in ends an unsettled lease at once and is never overwritten", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    const provider = gate();
    const started = gate();
    const first = withConnectionRefreshLease(one.db, cred, {
      exchange: async () => {
        started.open();
        await provider.opened;
        return "refresh-2";
      },
      record: record(one, cred),
    });
    await started.opened;
    await shared.admin`update connections set
      credential_encrypted = ${enc({ access_token: "new", refresh_token: "signed-in-again" })},
      version = version + 1 where id = ${row.id}`;
    const renewed = await row.load();
    expect(
      await withConnectionRefreshLease(two.db, renewed, {
        exchange: async () => "signed-in-2",
        record: record(two, renewed),
      }),
    ).toEqual({ status: "completed", value: true });
    provider.open();
    expect(await first).toEqual({ status: "completed", value: false });
    expect((await row.load()).credential.refresh_token).toBe("signed-in-2");
  });

  test("a diagnostic saved during the call does not discard the rotated token", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    const outcome = await withConnectionRefreshLease(one.db, cred, {
      exchange: async () => {
        expect(
          await setConnectionStatus(two.db, row.workspaceId, "active", "address refused", {
            id: row.id,
            version: cred.version,
          }),
        ).toBe(true);
        return "refresh-2";
      },
      record: record(one, cred),
    });
    expect(outcome).toEqual({ status: "completed", value: true });
    expect(await row.load()).toMatchObject({
      version: cred.version + 2,
      credential: { refresh_token: "refresh-2" },
    });
  });

  test("a failure that may pass frees the lease; a refused token is not sent again", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    await expect(
      withConnectionRefreshLease(one.db, cred, {
        exchange: async () => {
          throw new ConnectionRefreshHttpError(503);
        },
        record: record(one, cred),
      }),
    ).rejects.toThrow("HTTP 503");
    await expect(
      withConnectionRefreshLease(one.db, cred, {
        exchange: async () => {
          throw new ConnectionRefreshHttpError(400, "invalid_grant");
        },
        record: record(one, cred),
      }),
    ).rejects.toThrow("HTTP 400");
    let sent = 0;
    const waiting = withConnectionRefreshLease(two.db, cred, {
      exchange: async () => {
        sent += 1;
        return "refresh-2";
      },
      record: record(two, cred),
    });
    await Bun.sleep(300);
    await setConnectionStatus(one.db, row.workspaceId, "needs_reauth", "refused", {
      id: row.id,
      version: cred.version,
    });
    expect(await waiting).toEqual({ status: "changed" });
    expect(sent).toBe(0);
  });

  test("a token the provider got but never answered for is not sent again", async () => {
    if (!shared) return;
    for (const [refreshed, next] of [
      ["refresh-2", "interrupted"],
      // The provider returned the same token last time, so asking again is safe.
      ["refresh-1", "asked again"],
    ] as const) {
      const row = await fixture();
      const first = await row.load();
      expect(
        await withConnectionRefreshLease(one.db, first, {
          exchange: async () => refreshed,
          record: record(one, first),
        }),
      ).toEqual({ status: "completed", value: true });
      const cred = await row.load();
      const unanswered = withConnectionRefreshLease(one.db, cred, {
        exchange: async () => {
          throw new ConnectionRefreshUnansweredError();
        },
        record: record(one, cred),
      });
      let sent = 0;
      const again = () =>
        withConnectionRefreshLease(two.db, cred, {
          exchange: async () => {
            sent += 1;
            return "refresh-3";
          },
          record: record(two, cred),
        });
      if (next === "interrupted") {
        await expect(unanswered).rejects.toBeInstanceOf(ConnectionRefreshInterruptedError);
        await setConnectionStatus(one.db, row.workspaceId, "needs_reauth", "interrupted", {
          id: row.id,
          version: cred.version,
        });
        expect(await again()).toEqual({ status: "changed" });
        expect(sent).toBe(0);
      } else {
        await expect(unanswered).rejects.toBeInstanceOf(ConnectionRefreshUnansweredError);
        expect(await again()).toEqual({ status: "completed", value: true });
        expect(sent).toBe(1);
      }
    }
  });

  test("the previous release and this one never refresh the same token together", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    // The previous release: scope settings without the lease capability, its
    // advisory transaction lock, then a re-read before calling the provider.
    const previousRelease = <T>(work: (visible: number) => Promise<T>) =>
      two.db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('opengeni.account_id', ${row.accountId}, true),
          set_config('opengeni.workspace_id', ${row.workspaceId}, true)`);
        await tx.execute(sql`select pg_advisory_xact_lock(
          hashtextextended(${`connection-refresh:${row.id}`}, 0))`);
        const seen = await tx.execute(sql`select id from connections where id = ${row.id}`);
        return await work([...(seen as unknown as Iterable<unknown>)].length);
      });

    // It is mid-call: this release's claim waits for it.
    const provider = gate();
    const started = gate();
    const previous = previousRelease(async (visible) => {
      started.open();
      await provider.opened;
      return visible;
    });
    await started.opened;
    let sent = 0;
    const current = withConnectionRefreshLease(one.db, cred, {
      exchange: async () => {
        sent += 1;
        // This release is mid-call: the previous one finds nothing to refresh,
        // while a session that knows leases still reads the connection.
        expect(await previousRelease(async (visible) => visible)).toBe(0);
        expect((await row.load()).status).toBe("active");
        return "refresh-2";
      },
      record: record(one, cred),
    });
    await Bun.sleep(300);
    expect(sent).toBe(0);
    provider.open();
    expect(await previous).toBe(1);
    expect(await current).toEqual({ status: "completed", value: true });
    expect(await previousRelease(async (visible) => visible)).toBe(1);

    // After a rollback, a lease nobody settled hides the row only until it ends.
    await abandon(await row.load());
    expect(await previousRelease(async (visible) => visible)).toBe(1);
  });

  test("refuses to run inside a transaction", async () => {
    if (!shared) return;
    const cred = await (await fixture()).load();
    await expect(
      one.db.transaction(
        async (tx) =>
          await withConnectionRefreshLease(tx as never, cred, {
            exchange: async () => "refresh-2",
            record: record(one, cred),
          }),
      ),
    ).rejects.toThrow("cannot run inside a transaction");
  });
});

describe("whether a refresh token may have reached the provider", () => {
  const refresh = (tokenEndpoint: string) =>
    refreshOAuthConnectionCredential(
      {
        id: crypto.randomUUID(),
        accountId: crypto.randomUUID(),
        workspaceId: crypto.randomUUID(),
        subjectId: null,
        providerDomain: "oauth.example.com",
        kind: "oauth2",
        status: "active",
        version: 1,
        credential: {
          access_token: "access-1",
          refresh_token: "refresh-1",
          token_endpoint: tokenEndpoint,
          client_id: "client",
        },
        expiresAt: null,
        grantedScopes: [],
        metadata: {},
      } as unknown as ConnectionCredentialForBroker,
      { providerDomain: "oauth.example.com", kind: "oauth2" },
      settings,
    );

  test("only a request that got through without a usable answer counts as sent", async () => {
    let requests = 0;
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 30,
      fetch: async (request, bun) => {
        requests += 1;
        switch (new URL(request.url).pathname) {
          case "/dropped":
            bun.timeout(request, 1);
            await Bun.sleep(5_000);
            return new Response(null);
          case "/unreadable":
            return new Response("{");
          case "/gateway":
            return new Response(null, { status: 504 });
          default:
            return new Response(null, { status: 503 });
        }
      },
    });
    try {
      const base = `http://127.0.0.1:${server.port}`;
      for (const path of ["/dropped", "/unreadable", "/gateway"])
        await expect(refresh(base + path)).rejects.toBeInstanceOf(ConnectionRefreshUnansweredError);
      expect(requests).toBe(3);
      await expect(refresh(`${base}/busy`)).rejects.toBeInstanceOf(ConnectionRefreshHttpError);
      expect(requests).toBe(4);
      server.stop(true);
      const refused = await refresh(`${base}/closed`).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(Error);
      expect(refused).not.toBeInstanceOf(ConnectionRefreshUnansweredError);
    } finally {
      server.stop(true);
    }
  }, 60_000);
});
