// opengeni:test-bounds-tolerate-load: the wait for a 60 s lease may run 5 s over; the other time limit is 2 s for about 0.1 s of work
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
  CONNECTION_REFRESH_LEASE_MS,
  type ConnectionRefreshLease,
  ConnectionRefreshNotAttemptedError,
  claimConnectionRefresh,
  withConnectionRefreshLease,
} from "../src/connection-refresh-lease";
import { REFRESH_LEASE_MS, REFRESH_LEASE_RENEW_MS, runRefreshLease } from "../src/refresh-lease";
import {
  ConnectionRefreshHttpError,
  isPermanentRefreshError,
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

async function fixture(expiresInMs = -1_000) {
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
    credentialEncrypted: enc({ access_token: "access-1", refresh_token: "refresh-1" }),
    expiresAt: new Date(Date.now() + expiresInMs),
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
      ...(lease ? { lease } : {}),
    });

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

/** The process that claimed died after the provider answered, before storing it. */
async function abandon(
  cred: ConnectionCredentialForBroker,
  expired = true,
): Promise<ConnectionRefreshLease> {
  // Only its claim is left: a dead process neither renews nor answers.
  const lease = await claimConnectionRefresh(one.db, cred, undefined);
  if (lease.status !== "claimed") throw new Error(`The lease is ${lease.status}`);
  if (expired) await expireLease(cred.id);
  return lease.lease;
}

const expireLease = async (id: string) =>
  void (await shared!.admin`update connections
    set refresh_lease_expires_at = now() - interval '1 second' where id = ${id}`);

/** A provider call that ends without an answer. */
const unanswered = async (): Promise<string> => {
  throw new DOMException("The operation timed out.", "TimeoutError");
};

const refreshed = (next: string) => async () => ({
  credential: { access_token: `access-${next}`, refresh_token: next },
  expiresAt: new Date(Date.now() + 3_600_000),
});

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
    expect(outcome).toEqual({ status: "completed", recorded: true });
    const [saved] = await shared.admin`
      select refresh_lease_owner, refresh_lease_expires_at, refresh_lease_failures,
        refresh_lease_generation::int as generation
      from connections where id = ${row.id}`;
    expect(saved).toEqual({
      refresh_lease_owner: null,
      refresh_lease_expires_at: null,
      refresh_lease_failures: 0,
      generation: 1,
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
    expect(await first).toEqual({ status: "completed", recorded: true });
    expect(await second).toEqual({ status: "changed" });
    expect(sent).toBe(0);
    expect((await row.load()).credential.refresh_token).toBe("refresh-2");
  });

  test("no answer, then success: the connection recovers by itself", async () => {
    if (!shared) return;
    const row = await fixture();
    const told: string[] = [];
    expect(await resolver(one, unanswered as never, told)(use(row))).toMatchObject({
      status: "auth_needed",
      reason: "refresh_failed",
    });
    expect(await row.load()).toMatchObject({ status: "active", lastError: null });
    const again = await resolver(two, refreshed("refresh-2"), told)(use(row));
    expect(again.status).toBe("ok");
    expect(told).toEqual([]);
    expect((await row.load()).credential.refresh_token).toBe("refresh-2");
  });

  test("no answer, then a refusal: the person is asked once to sign in", async () => {
    if (!shared) return;
    const row = await fixture();
    const told: string[] = [];
    await resolver(one, unanswered as never, told)(use(row));
    expect(told).toEqual([]);
    let sent = 0;
    const refused = resolver(
      two,
      async () => {
        sent += 1;
        throw new ConnectionRefreshHttpError(400, "invalid_grant");
      },
      told,
    );
    await refused(use(row));
    await refused(use(row));
    expect(sent).toBe(1);
    expect(told).toEqual([row.id]);
    expect((await row.load()).status).toBe("needs_reauth");
  });

  test("a holder that died before storing its answer is taken over, and can store nothing late", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    const lease = await abandon(cred);
    const outcome = await withConnectionRefreshLease(two.db, cred, {
      exchange: async () => {
        // Its answer arrives after all, while the second call is under way.
        expect(await record(one, cred)(lease, "refresh-late")).toBe(false);
        return "refresh-2";
      },
      record: record(two, cred),
    });
    expect(outcome).toEqual({ status: "completed", recorded: true });
    // And once more after the second answer was stored.
    expect(await record(one, cred)(lease, "refresh-late")).toBe(false);
    expect((await row.load()).credential.refresh_token).toBe("refresh-2");
  });

  test("a late failure of a lost lease doesn't end the lease of the next holder", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    const provider = gate();
    const started = gate();
    const first = withConnectionRefreshLease(one.db, cred, {
      exchange: async () => {
        started.open();
        await provider.opened;
        return await unanswered();
      },
      record: record(one, cred),
    });
    await started.opened;
    await expireLease(row.id);
    const second = await withConnectionRefreshLease(two.db, cred, {
      exchange: async () => {
        provider.open();
        await expect(first).rejects.toThrow("timed out");
        return "refresh-2";
      },
      record: record(two, cred),
    });
    expect(second).toEqual({ status: "completed", recorded: true });
  });

  test("requests that waited for a failed attempt fail with it instead of queueing up", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    const provider = gate();
    const started = gate();
    let sent = 0;
    const attempt = (client: DbClient) =>
      withConnectionRefreshLease(client.db, cred, {
        exchange: async () => {
          sent += 1;
          started.open();
          await provider.opened;
          return await unanswered();
        },
        record: record(client, cred),
      }).catch((error: unknown) => error);
    const first = attempt(one);
    await started.opened;
    const waiting = [attempt(two), attempt(two), attempt(two)];
    await Bun.sleep(400);
    provider.open();
    expect(await first).toBeInstanceOf(DOMException);
    for (const error of await Promise.all(waiting))
      expect(error).toBeInstanceOf(ConnectionRefreshNotAttemptedError);
    expect(sent).toBe(1);
  });

  test("the pause after a failure grows, and a stored answer resets it", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    const pauses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt += 1) {
      await withConnectionRefreshLease(one.db, cred, {
        exchange: unanswered,
        record: record(one, cred),
      }).catch(() => undefined);
      const [after] = await shared.admin<{ owner: string | null; pause: number }[]>`
        select refresh_lease_owner as owner, extract(epoch from
          refresh_lease_expires_at - clock_timestamp())::float8 as pause
        from connections where id = ${row.id}`;
      expect(after!.owner).toBeNull();
      pauses.push(after!.pause);
      await expireLease(row.id);
    }
    for (const [index, limit] of [1, 2, 4, 8, 8].entries()) {
      expect(pauses[index]!).toBeLessThanOrEqual(limit);
      expect(pauses[index]!).toBeGreaterThan(index === 0 ? -5 : limit - 6);
    }
    await withConnectionRefreshLease(one.db, cred, {
      exchange: async () => "refresh-2",
      record: record(one, cred),
    });
    const [saved] = await shared.admin`
      select refresh_lease_failures as failures from connections where id = ${row.id}`;
    expect(saved!.failures).toBe(0);
  });

  test("an answer that could not be stored is stored again before anything else", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    let sent = 0;
    let stores = 0;
    const outcome = await withConnectionRefreshLease(one.db, cred, {
      exchange: async () => {
        sent += 1;
        return "refresh-2";
      },
      record: async (lease, next) => {
        stores += 1;
        if (stores < 3) throw new Error("the database is restarting");
        return await record(one, cred)(lease, next);
      },
    });
    expect(outcome).toEqual({ status: "completed", recorded: true });
    expect([sent, stores]).toEqual([1, 3]);
    expect((await row.load()).credential.refresh_token).toBe("refresh-2");
  });

  test("a token that has not run out yet is used while the provider doesn't answer", async () => {
    if (!shared) return;
    const row = await fixture(50_000);
    let sent = 0;
    const resolve = resolver(one, (async () => {
      sent += 1;
      return await unanswered();
    }) as never);
    expect((await resolve(use(row))).status).toBe("ok");
    // During the pause the next use neither waits nor asks again.
    const [paused] = await shared.admin`update connections
      set refresh_lease_expires_at = now() + interval '1 minute' where id = ${row.id} returning id`;
    expect(paused).toBeDefined();
    expect((await resolve(use(row))).status).toBe("ok");
    expect(sent).toBe(1);
    // The destination rejected the token: it can't be offered again.
    await expireLease(row.id);
    expect(await resolve({ ...use(row), forceRefresh: true })).toMatchObject({
      status: "auth_needed",
      reason: "refresh_failed",
    });
    expect((await row.load()).status).toBe("active");
  });

  test("a token that still works is used at once while another process refreshes it", async () => {
    if (!shared) return;
    // Alive: the provider takes a while to answer the other process.
    const slow = await fixture(50_000);
    const provider = gate();
    const started = gate();
    let sent = 0;
    const first = resolver(one, (async () => {
      sent += 1;
      started.open();
      await provider.opened;
      return await refreshed("refresh-2")();
    }) as never)(use(slow));
    await started.opened;
    // Dead: nobody will ever settle this one.
    const dead = await fixture(50_000);
    await abandon(await dead.load(), false);
    const others = resolver(two, (async () => {
      sent += 1;
      return await refreshed("refresh-3")();
    }) as never);
    for (const row of [slow, dead]) {
      const at = performance.now();
      const result = await others(use(row));
      expect(result.status).toBe("ok");
      expect(result).toMatchObject({ headers: { authorization: "Bearer access-1" } });
      expect(performance.now() - at).toBeLessThan(2_000);
    }
    // In the same process too.
    expect(await resolver(one, unanswered as never)(use(slow))).toMatchObject({
      headers: { authorization: "Bearer access-1" },
    });
    provider.open();
    expect(await first).toMatchObject({ headers: { authorization: "Bearer access-refresh-2" } });
    expect(sent).toBe(1);
  });

  test("a request that must wait isn't answered by one that gives up", async () => {
    if (!shared) return;
    const row = await fixture(50_000);
    const cred = await row.load();
    const provider = gate();
    const started = gate();
    const first = withConnectionRefreshLease(two.db, cred, {
      exchange: async () => {
        started.open();
        await provider.opened;
        return "refresh-2";
      },
      record: record(two, cred),
    });
    await started.opened;
    const resolve = resolver(one, unanswered as never);
    const [ahead, forced] = [resolve(use(row)), resolve({ ...use(row), forceRefresh: true })];
    expect(await ahead).toMatchObject({ headers: { authorization: "Bearer access-1" } });
    provider.open();
    await first;
    expect(await forced).toMatchObject({ headers: { authorization: "Bearer access-refresh-2" } });
  });

  test("a dead holder is replaced when its lease ends if the token has run out", async () => {
    if (!shared) return;
    const row = await fixture();
    await abandon(await row.load(), false);
    const at = performance.now();
    const result = await resolver(two, refreshed("refresh-2") as never)(use(row));
    const waited = performance.now() - at;
    expect(result.status).toBe("ok");
    expect(waited).toBeGreaterThan(CONNECTION_REFRESH_LEASE_MS / 2);
    expect(waited).toBeLessThan(CONNECTION_REFRESH_LEASE_MS + 5_000);
  }, 90_000);

  test("the holder renews its lease while the provider answers", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    const left = async () =>
      Number(
        (
          await shared!
            .admin`select extract(epoch from refresh_lease_expires_at - clock_timestamp())
            * 1000 as ms from connections where id = ${row.id}`
        )[0]!.ms,
      );
    let atAnswer = 0;
    await withConnectionRefreshLease(one.db, cred, {
      exchange: async () => {
        await Bun.sleep(2 * REFRESH_LEASE_RENEW_MS + 2_000);
        atAnswer = await left();
        return "refresh-2";
      },
      record: record(one, cred),
    });
    // Unrenewed, two intervals and two seconds would be gone.
    expect(atAnswer).toBeGreaterThan(REFRESH_LEASE_MS - 2 * REFRESH_LEASE_RENEW_MS);
  }, 60_000);

  test("a provider that never answers is given up well before anyone else can claim", async () => {
    let expiresAt = 0;
    let abortedAt = 0;
    let renewals = 0;
    await expect(
      runRefreshLease<string, never, string>({
        claim: async () => {
          expiresAt = performance.now() + REFRESH_LEASE_MS;
          return { status: "claimed", lease: "mine" };
        },
        renew: async () => {
          renewals += 1;
          throw new Error("the database doesn't answer");
        },
        exchange: (_lease, signal) =>
          new Promise((_resolve, reject) =>
            signal.addEventListener("abort", () => {
              abortedAt = performance.now();
              reject(signal.reason);
            }),
          ),
        record: async () => true,
        release: async () => undefined,
      }),
    ).rejects.toThrow("didn't answer in time");
    expect(renewals).toBeGreaterThan(1);
    expect(expiresAt - abortedAt).toBeGreaterThan(20_000);
  }, 60_000);

  test("a holder that loses the database for 22 seconds after the answer still stores it", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    let sent = 0;
    let down = false;
    // Only this process loses the database: every transaction it opens fails.
    const holder = new Proxy(one.db, {
      get(target, property) {
        if (down && property === "transaction")
          return async () => {
            throw new Error("the database doesn't answer");
          };
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const started = gate();
    const first = withConnectionRefreshLease(holder, cred, {
      exchange: async () => {
        sent += 1;
        started.open();
        await Bun.sleep(500);
        down = true;
        setTimeout(() => (down = false), 22_000);
        return "refresh-2";
      },
      record: record({ db: holder } as DbClient, cred),
    });
    await started.opened;
    // Its token has run out, so it waits, and must not send the old one.
    const second = withConnectionRefreshLease(two.db, cred, {
      exchange: async () => {
        sent += 1;
        return "refresh-3";
      },
      record: record(two, cred),
    });
    const at = performance.now();
    expect(await first).toEqual({ status: "completed", recorded: true });
    expect(performance.now() - at).toBeGreaterThan(21_000);
    expect(await second).toEqual({ status: "changed" });
    expect(sent).toBe(1);
    expect((await row.load()).credential.refresh_token).toBe("refresh-2");
  }, 60_000);

  test("an answer is stored after the lease ran out only if nobody else has claimed", async () => {
    if (!shared) return;
    for (const claimedByOther of [false, true]) {
      const row = await fixture();
      const cred = await row.load();
      const outcome = await withConnectionRefreshLease(one.db, cred, {
        exchange: async () => {
          await expireLease(row.id);
          if (claimedByOther)
            await withConnectionRefreshLease(two.db, cred, {
              exchange: async () => "refresh-other",
              record: record(two, cred),
            });
          return "refresh-2";
        },
        record: record(one, cred),
      });
      expect(outcome).toEqual({ status: "completed", recorded: !claimedByOther });
      expect((await row.load()).credential.refresh_token).toBe(
        claimedByOther ? "refresh-other" : "refresh-2",
      );
    }
  });

  test("an answer never overwrites a newer sign-in, and frees it", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    const outcome = await withConnectionRefreshLease(one.db, cred, {
      exchange: async () => {
        await shared!.admin`update connections set
          credential_encrypted = ${enc({ access_token: "new", refresh_token: "signed-in-again" })},
          version = version + 1 where id = ${row.id}`;
        return "refresh-2";
      },
      record: record(one, cred),
    });
    expect(outcome).toEqual({ status: "completed", recorded: false });
    const renewed = await row.load();
    expect(renewed.credential.refresh_token).toBe("signed-in-again");
    expect(
      await withConnectionRefreshLease(
        two.db,
        renewed,
        { exchange: async () => "signed-in-2", record: record(two, renewed) },
        { wait: false },
      ),
    ).toEqual({ status: "completed", recorded: true });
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
    expect(outcome).toEqual({ status: "completed", recorded: true });
    expect(await row.load()).toMatchObject({
      version: cred.version + 2,
      credential: { refresh_token: "refresh-2" },
    });
  });

  test("the previous release and this one never refresh the same token together", async () => {
    if (!shared) return;
    const row = await fixture();
    const cred = await row.load();
    // The previous release: scope settings without the lease capability, its
    // advisory transaction lock, then a re-read before calling the provider.
    const previousRelease = <T>(work: (visible: number) => Promise<T>, refreshing = true) =>
      two.db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('opengeni.account_id', ${row.accountId}, true),
          set_config('opengeni.workspace_id', ${row.workspaceId}, true)`);
        if (refreshing)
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
        // Every read that isn't a refresh sees it, in either release.
        expect(await previousRelease(async (visible) => visible, false)).toBe(1);
        expect((await row.load()).status).toBe("active");
        return "refresh-2";
      },
      record: record(one, cred),
    });
    await Bun.sleep(300);
    expect(sent).toBe(0);
    provider.open();
    expect(await previous).toBe(1);
    expect(await current).toEqual({ status: "completed", recorded: true });
    expect(await previousRelease(async (visible) => visible)).toBe(1);

    // After a rollback, a lease nobody settled hides the row only until it ends.
    await abandon(await row.load());
    expect(await previousRelease(async (visible) => visible)).toBe(1);
  });

  test("the lifecycle backfill's read capability is no way around the lease", async () => {
    if (!shared) return;
    const row = await fixture();
    await abandon(await row.load());
    await shared.admin`update connections
      set refresh_lease_owner = gen_random_uuid(), refresh_lease_expires_at = now() + interval '1 minute'
      where id = ${row.id}`;
    /** What a refresh by the previous release reads, after `before` in its transaction. */
    const visible = async (before = sql`select 1`) =>
      await two.db.transaction(async (tx) => {
        await tx.execute(sql`select set_config('opengeni.account_id', ${row.accountId}, true),
          set_config('opengeni.workspace_id', ${row.workspaceId}, true)`);
        await tx.execute(sql`select pg_advisory_xact_lock(
          hashtextextended(${`connection-refresh:${row.id}`}, 0))`);
        await tx.execute(before);
        const seen = await tx.execute(sql`select id from connections where id = ${row.id}`);
        return [...(seen as unknown as Iterable<unknown>)].length;
      });
    expect(await visible()).toBe(0);
    // The runtime role can neither open the capability nor use one that a
    // backfill opened in its own transaction.
    const open = sql`insert into opengeni_private.lifecycle_backfill_read_capabilities
      (backend_pid, transaction_id) values (pg_backend_pid(), pg_current_xact_id())`;
    const refused = await visible(open).then(
      () => null,
      (error: { cause?: { code?: string } }) => error.cause?.code,
    );
    expect(refused).toBe("42501");
    await shared.admin.begin(async (tx) => {
      await tx`insert into opengeni_private.lifecycle_backfill_read_capabilities
        (backend_pid, transaction_id) values (pg_backend_pid(), pg_current_xact_id())`;
      expect(await visible()).toBe(0);
      await tx`delete from opengeni_private.lifecycle_backfill_read_capabilities
        where backend_pid = pg_backend_pid()`;
    });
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

describe("a refresh without a usable answer", () => {
  const refresh = (tokenEndpoint: string, signal?: AbortSignal) =>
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
      signal ? { signal } : {},
    );

  test("is never taken for a refusal, and nothing is sent after the deadline", async () => {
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
      for (const path of ["/dropped", "/unreadable", "/gateway", "/busy"]) {
        const error = await refresh(base + path).catch((failure: unknown) => failure);
        expect(error).toBeInstanceOf(Error);
        expect(isPermanentRefreshError(error)).toBe(false);
      }
      expect(requests).toBe(4);
      await expect(refresh(`${base}/busy`, AbortSignal.abort())).rejects.toThrow();
      expect(requests).toBe(4);
    } finally {
      server.stop(true);
    }
  }, 60_000);
});
