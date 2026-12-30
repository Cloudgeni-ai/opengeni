// opengeni:test-bounds-tolerate-load: waits for a 60 s lease may run 8 s over; the other time limit is 5 s for about 0.1 s of work
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CodexReloginRequired } from "@opengeni/codex";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  buildSubscriptionCoreCodexTokenResolver,
  createDb,
  refreshSubscriptionCoreCodexCredential,
  type DbClient,
} from "../src";
import { rawRows, withRlsContext } from "../src/database";
import { decryptEnvironmentValue, encryptEnvironmentValue } from "../src/environment-crypto";
import { nestedPostgresSqlState } from "../src/persistence-errors";
import {
  resolveSubscriptionAdministration,
  setSubscriptionAdministrationSubject,
} from "../src/subscription-core/account-administrator";
import { disconnectSubscriptionCoreConnection } from "../src/subscription-core/connections";
import {
  claimSubscriptionRefreshAsAdministrator,
  withSubscriptionRefreshLease,
} from "../src/subscription-core/refresh-lease";
import { REFRESH_LEASE_MS } from "../src/refresh-lease";
import { settleSubscriptionRefreshes } from "../src/subscription-core/background-refresh";
import { renewSubscriptionCoreRefresh } from "../src/subscription-core-repository";
import { SUBSCRIPTION_CORE_CODEX } from "../src/subscription-core-codex-adapter";
import { claimSubscriptionCoreTurnRefresh } from "../src/subscription-core-placement-world";
import {
  ownerlessRefreshFixture,
  ownerlessRefreshKey,
  ownerlessRefreshSettings,
} from "./fixtures/ownerless-codex-refresh";
import { previousReleaseCodexRefresh } from "./fixtures/previous-release-subscription-refresh";

const real = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase;
let setup: DbClient;
let one: DbClient;
let two: DbClient;

beforeAll(async () => {
  if (!real) return;
  const acquired = await acquireSharedTestDatabase("subscription-refresh-lease");
  if (!acquired) throw new Error("Real PostgreSQL required");
  shared = acquired;
  setup = createDb(shared.appUrl, { max: 2 });
  // Two processes, each with a single pooled connection: a refresh that keeps
  // one while the provider answers would starve every other query.
  one = createDb(shared.appUrl, { max: 1 });
  two = createDb(shared.appUrl, { max: 1 });
}, 180_000);
afterAll(async () => {
  await settleSubscriptionRefreshes();
  await Promise.all([setup?.close(), one?.close(), two?.close()]);
  await shared?.release();
}, 180_000);

type Fixture = Awaited<ReturnType<typeof ownerlessRefreshFixture>>;
const fixture = () => ownerlessRefreshFixture({ admin: shared.admin, client: setup }, true);

const tokens = (name: string) => ({
  accessToken: `access-${name}`,
  refreshToken: `refresh-${name}`,
  idToken: "synthetic-id",
});
const encrypted = (name: string) =>
  encryptEnvironmentValue(
    ownerlessRefreshKey,
    JSON.stringify({
      access_token: `access-${name}`,
      refresh_token: `refresh-${name}`,
      id_token: "synthetic-id",
    }),
  );
const rotated = (name: string) => ({
  credentialEncrypted: encrypted(name),
  expiresAt: new Date(Date.now() + 3_600_000),
  refreshedAt: new Date(),
  planType: null,
});

/** One chat turn's refresh in process `client`. */
const refresh = (
  client: DbClient,
  state: Fixture,
  provider: (refreshToken: string) => Promise<ReturnType<typeof tokens>>,
  generation = 1,
) =>
  refreshSubscriptionCoreCodexCredential(
    client.db,
    ownerlessRefreshSettings,
    state.identity,
    state.lease,
    generation,
    { refresh: provider },
  );

const target = (state: Fixture) => ({
  provider: SUBSCRIPTION_CORE_CODEX.adapter.provider,
  accountId: state.accountId,
  workspaceId: state.workspaceId,
  connectionId: state.connectionId,
});

/** The same refresh, with the provider's answer and the store in the test's hands. */
function heldRefresh(client: DbClient, state: Fixture, name: string) {
  const claimed = Promise.withResolvers<void>();
  const answer = Promise.withResolvers<void>();
  const result = withSubscriptionRefreshLease(
    client.db,
    target(state),
    1,
    (request) =>
      claimSubscriptionCoreTurnRefresh(
        client.db,
        SUBSCRIPTION_CORE_CODEX,
        { ...state.identity, ...state.lease },
        request,
      ),
    {
      exchange: async () => {
        claimed.resolve();
        await answer.promise;
        return name;
      },
      record: (settle, answered) => settle.persist(rotated(answered)),
    },
  );
  void result.catch(claimed.reject);
  return { claimed: claimed.promise, answer: () => (answer.resolve(), result) };
}

/** A process that died right after its claim: nobody renews or settles it. */
async function die(client: DbClient, state: Fixture) {
  const claim = await claimSubscriptionCoreTurnRefresh(
    client.db,
    SUBSCRIPTION_CORE_CODEX,
    { ...state.identity, ...state.lease },
    {
      owner: crypto.randomUUID(),
      observedRefreshGeneration: 1,
      failuresBefore: undefined,
      wait: true,
    },
  );
  expect(claim.status).toBe("claimed");
}

/** The turn's bearer in process `client`, as a model request asks for it. */
const bearer = (client: DbClient, state: Fixture, provider: () => Promise<unknown>) =>
  buildSubscriptionCoreCodexTokenResolver(
    client.db,
    ownerlessRefreshSettings,
    state.identity,
    state.lease,
    { refresh: provider as never },
  );

/** Inside Codex's five-minute refresh window, but still accepted. */
const worksFor = (state: Fixture, seconds: number) => shared.admin`update subscription_connections
  set expires_at = clock_timestamp() + ${seconds} * interval '1 second'
  where id = ${state.connectionId}::uuid`;

const timed = async <T>(work: () => Promise<T>) => {
  const startedAt = performance.now();
  const value = await work();
  return { value, ms: performance.now() - startedAt };
};

async function stored(state: Fixture) {
  const [row] = await shared.admin<
    {
      status: string;
      credential: string;
      generation: number;
      owner: string | null;
      failures: number;
      pause: number | null;
    }[]
  >`select status, credential_encrypted as credential, refresh_generation::int as generation,
      refresh_lease_owner::text as owner, refresh_lease_failures as failures,
      extract(epoch from refresh_lease_expires_at - clock_timestamp())::float8 as pause
    from subscription_connections where id = ${state.connectionId}::uuid`;
  const refreshToken = row!.credential
    ? (
        JSON.parse(decryptEnvironmentValue(ownerlessRefreshKey, row!.credential)) as {
          refresh_token: string;
        }
      ).refresh_token
    : null;
  return { ...row!, refreshToken };
}

/** Time passes: a lease, or the pause after a failed attempt, runs out. */
const expire = (state: Fixture) => shared.admin`update subscription_connections
  set refresh_lease_expires_at = clock_timestamp() - interval '1 second'
  where id = ${state.connectionId}::uuid`;

const unanswered = async (): Promise<ReturnType<typeof tokens>> => {
  throw new DOMException("The operation timed out.", "TimeoutError");
};

describe.skipIf(!real)("subscription refresh lease", () => {
  test("holds no database connection or transaction while the provider answers", async () => {
    const state = await fixture();
    const outcome = await refresh(one, state, async (sent) => {
      expect(sent).toBe("synthetic-refresh");
      // The only connection of this process is free, and nothing holds the
      // connection's refresh lock or its row.
      expect(await rawRows(one.db, sql`select 1 as free`)).toEqual([{ free: 1 }]);
      const [held] = await shared.admin<{ free: boolean }[]>`
        select pg_try_advisory_xact_lock(
          hashtextextended(${`subscription-refresh:${state.connectionId}`}, 0)) as free`;
      expect(held!.free).toBe(true);
      await shared.admin`select id from subscription_connections
        where id = ${state.connectionId}::uuid for update nowait`;
      return tokens("2");
    });
    expect(outcome).toMatchObject({ kind: "refreshed", refreshGeneration: 2 });
    expect(await stored(state)).toMatchObject({
      refreshToken: "refresh-2",
      generation: 2,
      owner: null,
      failures: 0,
    });
  });

  test("two processes never send the same token; the second uses the first one's answer", async () => {
    const state = await fixture();
    const answer = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const sent: string[] = [];
    const first = refresh(one, state, async (token) => {
      sent.push(token);
      asked.resolve();
      await answer.promise;
      return tokens("2");
    });
    await asked.promise;
    const second = refresh(two, state, async (token) => {
      sent.push(token);
      return tokens("other");
    });
    await Bun.sleep(400);
    // It waits without its connection.
    expect(await rawRows(two.db, sql`select 1 as free`)).toEqual([{ free: 1 }]);
    answer.resolve();
    expect((await first).kind).toBe("refreshed");
    expect((await second).kind).toBe("superseded");
    expect(sent).toEqual(["synthetic-refresh"]);
  });

  test("no answer, then success: the connection recovers by itself", async () => {
    const state = await fixture();
    expect((await refresh(one, state, unanswered)).kind).toBe("error");
    expect(await stored(state)).toMatchObject({ status: "active", owner: null, failures: 1 });
    await expire(state);
    const sent: string[] = [];
    const retried = await refresh(two, state, async (token) => {
      sent.push(token);
      return tokens("2");
    });
    expect(retried.kind).toBe("refreshed");
    expect(sent).toEqual(["synthetic-refresh"]);
    expect(await stored(state)).toMatchObject({ refreshToken: "refresh-2", failures: 0 });
  });

  test("no answer, then a refusal: only the provider's refusal asks for a new sign-in", async () => {
    const state = await fixture();
    await refresh(one, state, unanswered);
    expect((await stored(state)).status).toBe("active");
    await expire(state);
    const refused = () =>
      refresh(two, state, async () => {
        throw new CodexReloginRequired("invalid_grant");
      });
    expect(await refused()).toMatchObject({ kind: "relogin", marked: true });
    expect(await stored(state)).toMatchObject({ status: "needs_relogin", owner: null });
    // Nobody asks the provider about it again.
    expect((await refused()).kind).toBe("refused");
  });

  test("the pause after a failed attempt grows to eight seconds, and a waiting request fails with the attempt", async () => {
    const state = await fixture();
    for (const seconds of [1, 2, 4, 8, 8]) {
      expect((await refresh(one, state, unanswered)).kind).toBe("error");
      const { pause } = await stored(state);
      expect(pause!).toBeGreaterThan(seconds - 1);
      expect(pause!).toBeLessThanOrEqual(seconds);
      await expire(state);
    }
    const fail = Promise.withResolvers<never>();
    const asked = Promise.withResolvers<void>();
    const first = refresh(one, state, () => (asked.resolve(), fail.promise));
    await asked.promise;
    let sent = 0;
    const second = refresh(two, state, async () => (sent++, tokens("2")));
    await Bun.sleep(300);
    fail.reject(new Error("provider unavailable"));
    expect((await first).kind).toBe("error");
    expect((await second).kind).toBe("error");
    expect(sent).toBe(0);
  });

  test("a token that still works is used at once: dead holder, slow provider, provider down", async () => {
    const never = async () => {
      throw new Error("must not ask the provider");
    };
    const dead = await fixture();
    await worksFor(dead, 240);
    await die(one, dead);
    const past = await timed(() => bearer(two, dead, never).getToken());
    expect(past.value.accessToken).toBe("synthetic-access");
    expect(past.ms).toBeLessThan(5_000);

    const slow = await fixture();
    await worksFor(slow, 240);
    const holder = heldRefresh(one, slow, "2");
    await holder.claimed;
    // The holder answers only afterwards, so this one cannot have waited for it.
    expect((await bearer(two, slow, never).getToken()).accessToken).toBe("synthetic-access");
    await holder.answer();
    expect((await bearer(two, slow, never).getToken()).accessToken).toBe("access-2");

    // The request that starts the refresh doesn't wait for it either.
    const own = await fixture();
    await worksFor(own, 240);
    const answer = Promise.withResolvers<void>();
    const started = await timed(() =>
      bearer(one, own, async () => (await answer.promise, tokens("2"))).getToken(),
    );
    expect(started.value.accessToken).toBe("synthetic-access");
    let closing = true;
    const settled = settleSubscriptionRefreshes().then(() => (closing = false));
    await Bun.sleep(300);
    expect(closing).toBe(true);
    expect(await stored(own)).toMatchObject({ generation: 1, refreshToken: "synthetic-refresh" });
    answer.resolve();
    await settled;
    expect(await stored(own)).toMatchObject({
      generation: 2,
      refreshToken: "refresh-2",
      owner: null,
    });

    const down = await fixture();
    await worksFor(down, 240);
    let asked = 0;
    const unavailable = async () => {
      asked += 1;
      return await unanswered();
    };
    for (let call = 0; call < 4; call += 1) {
      const answered = await timed(() => bearer(two, down, unavailable).getToken());
      expect(answered.value.accessToken).toBe("synthetic-access");
    }
    await settleSubscriptionRefreshes();
    // At least one call fell into the pause and went on without asking.
    expect(asked).toBeGreaterThan(0);
    expect((await stored(down)).status).toBe("active");
    // A request whose token was refused must refresh, so it does fail.
    await expect(bearer(two, down, unavailable).refresh()).rejects.toThrow("timed out");
  });

  test("a dead holder is replaced when its lease ends if the token has run out", async () => {
    const state = await fixture();
    await die(one, state);
    const taken = await timed(() => bearer(two, state, async () => tokens("2")).getToken());
    expect(taken.value.accessToken).toBe("access-2");
    expect(taken.ms).toBeGreaterThan(REFRESH_LEASE_MS - 5_000);
    expect(taken.ms).toBeLessThan(REFRESH_LEASE_MS + 8_000);
  }, 90_000);

  test("the holder renews its lease while the provider answers", async () => {
    const state = await fixture();
    const first = heldRefresh(one, state, "2");
    await first.claimed;
    await Bun.sleep(12_000);
    // Unrenewed, twelve seconds would be gone.
    expect((await stored(state)).pause! * 1_000).toBeGreaterThan(REFRESH_LEASE_MS - 10_000);
    expect(await first.answer()).toMatchObject({ status: "completed", recorded: true });
  }, 60_000);

  test("the previous release waits through a dead holder and then refreshes", async () => {
    const state = await fixture();
    await die(one, state);
    const waited = await timed(() =>
      previousReleaseCodexRefresh(
        two.db,
        { ...state.identity, ...state.lease },
        async (_tx, credential) => credential.refreshGeneration,
      ),
    );
    expect(waited.value).toEqual({ status: "completed", value: 1 });
    expect(waited.ms).toBeLessThan(REFRESH_LEASE_MS + 8_000);
  }, 90_000);

  test("outside a turn the previous release waits without blocking model requests", async () => {
    const state = await fixture();
    await die(one, state);
    let done = false;
    const waiting = withRlsContext(
      two.db,
      { accountId: state.accountId, workspaceId: state.workspaceId },
      async (tx) =>
        await tx.execute(sql`select * from opengeni_private.begin_subscription_codex_apps_refresh(
          ${state.accountId}::uuid, ${state.workspaceId}::uuid, ${state.connectionId}::uuid)`),
    ).finally(() => (done = true));
    for (let second = 0; second < 3; second += 1) {
      await Bun.sleep(1_000);
      // Model requests share the refresh lock.
      const [request] = await shared.admin`select pg_try_advisory_xact_lock_shared(
        hashtextextended(${`subscription-refresh:${state.connectionId}`}, 0)) as free`;
      expect(request!.free).toBe(true);
      expect(done).toBe(false);
    }
    await expire(state);
    await waiting;
  }, 60_000);

  test("a lost lease is not renewed", async () => {
    const state = await fixture();
    const holder = heldRefresh(one, state, "2");
    await holder.claimed;
    const renew = (lease: string) =>
      withRlsContext(
        two.db,
        { accountId: state.accountId, workspaceId: state.workspaceId },
        async (tx) => {
          await tx.execute(
            sql`select set_config('opengeni.subscription_refresh_settle', ${lease}, true)`,
          );
          return await renewSubscriptionCoreRefresh(tx, target(state));
        },
      );
    const { owner } = await stored(state);
    await expire(state);
    expect(await renew(`${crypto.randomUUID()}:1:renew`)).toBe(false);
    expect(await renew(`${owner}:2:renew`)).toBe(false);
    expect((await stored(state)).pause!).toBeLessThan(0);
    expect(await renew(`${owner}:1:renew`)).toBe(true);
    const renewed = await stored(state);
    expect(renewed.pause!).toBeGreaterThan(50);
    expect(renewed.failures).toBe(0);
    await holder.answer();
    expect(await renew(`${owner}:1:renew`)).toBe(false);
  });

  test("a holder that died is taken over, and its late answer stores nothing, before or after the new one", async () => {
    for (const order of ["late first", "new first"] as const) {
      const state = await fixture();
      const dead = heldRefresh(one, state, "late");
      await dead.claimed;
      await expire(state);
      const next = heldRefresh(two, state, "2");
      await next.claimed;
      const settleLate = async () =>
        expect(await dead.answer()).toMatchObject({ status: "completed", recorded: false });
      const settleNew = async () =>
        expect(await next.answer()).toMatchObject({ status: "completed", recorded: true });
      if (order === "late first") {
        await settleLate();
        // The next holder still has its lease.
        expect((await stored(state)).owner).not.toBeNull();
        await settleNew();
      } else {
        await settleNew();
        await settleLate();
      }
      expect(await stored(state)).toMatchObject({ refreshToken: "refresh-2", generation: 2 });
    }
  });

  test("an answer after the lease ran out is still stored while nobody else claimed", async () => {
    const state = await fixture();
    const slow = heldRefresh(one, state, "2");
    await slow.claimed;
    await expire(state);
    expect(await slow.answer()).toMatchObject({ recorded: true });
    expect((await stored(state)).refreshToken).toBe("refresh-2");
  });

  test("a new token is stored even if the turn lost the connection or it was set aside meanwhile", async () => {
    const lost = await fixture();
    const outcome = await refresh(one, lost, async () => {
      await shared.admin`delete from subscription_leases
        where connection_id = ${lost.connectionId}::uuid`;
      return tokens("2");
    });
    expect(outcome.kind).toBe("refreshed");
    expect((await stored(lost)).refreshToken).toBe("refresh-2");

    const quarantined = await fixture();
    await refresh(one, quarantined, async () => {
      await shared.admin`update subscription_connections set status = 'error'
        where id = ${quarantined.connectionId}::uuid`;
      return tokens("2");
    });
    expect(await stored(quarantined)).toMatchObject({
      status: "error",
      refreshToken: "refresh-2",
      owner: null,
    });
  });

  test("an administrator demoted during the call loses access, not the connection's new token", async () => {
    const state = await fixture();
    const administration = await resolveSubscriptionAdministration({
      accountId: state.accountId,
      subjectId: state.subjectId,
    });
    const scoped = <T>(use: Parameters<typeof withRlsContext<T>>[2]) =>
      withRlsContext(one.db, { accountId: state.accountId, workspaceId: null }, async (tx) => {
        await setSubscriptionAdministrationSubject(tx, administration);
        return await use(tx);
      });
    const asAdministrator = (generation: number, during: () => Promise<unknown>) =>
      withSubscriptionRefreshLease(
        one.db,
        { ...target(state), workspaceId: null },
        generation,
        (request) =>
          scoped((tx) =>
            claimSubscriptionRefreshAsAdministrator(
              tx,
              state.connectionId,
              request,
              sql`connection.id = ${state.connectionId}::uuid`,
            ),
          ),
        {
          exchange: async () => void (await during()),
          record: (settle) => settle.persist(rotated("2")),
        },
      );
    expect(
      await asAdministrator(
        1,
        () => shared.admin`update organization_memberships set role = 'member'
          where account_id = ${state.accountId}::uuid and subject_id = ${state.subjectId}`,
      ),
    ).toMatchObject({ status: "completed", recorded: true });
    expect((await stored(state)).refreshToken).toBe("refresh-2");
    expect(await asAdministrator(2, async () => undefined)).toEqual({
      status: "refused",
      reason: "refused",
    });
  });

  test("an answer never overwrites a newer sign-in or brings back a removed one, and frees both", async () => {
    const reconnected = await fixture();
    const outcome = await refresh(one, reconnected, async () => {
      await shared.admin`update subscription_connections
        set credential_encrypted = ${encrypted("signed-in-again")}
        where id = ${reconnected.connectionId}::uuid`;
      return tokens("2");
    });
    expect(outcome.kind).toBe("superseded");
    expect(await stored(reconnected)).toMatchObject({
      refreshToken: "refresh-signed-in-again",
      generation: 2,
      owner: null,
      failures: 0,
    });

    const removed = await fixture();
    const late = await refresh(one, removed, async () => {
      await shared.admin`delete from subscription_leases
        where connection_id = ${removed.connectionId}::uuid`;
      expect(
        await disconnectSubscriptionCoreConnection(setup.db, SUBSCRIPTION_CORE_CODEX, {
          accountId: removed.accountId,
          workspaceId: null,
          subjectId: removed.subjectId,
          connectionId: removed.connectionId,
        }),
      ).toMatchObject({ outcome: "removed" });
      return tokens("2");
    });
    expect(late).toEqual({ kind: "superseded" });
    expect(await stored(removed)).toMatchObject({ refreshToken: null, owner: null });
  });

  test("the lease cannot be taken or used by a caller without access or with a wrong lease", async () => {
    const state = await fixture();
    const held = heldRefresh(one, state, "2");
    await held.claimed;
    const settle = (lease: string) =>
      withRlsContext(
        two.db,
        { accountId: state.accountId, workspaceId: state.workspaceId },
        async (tx) => {
          await tx.execute(
            sql`select set_config('opengeni.subscription_refresh_settle', ${lease}, true)`,
          );
          const [row] = await rawRows<{ persisted: boolean }>(
            tx,
            sql`select opengeni_private.persist_subscription_core_refresh_with_plan('codex',
              ${state.accountId}::uuid, ${state.workspaceId}::uuid, null::uuid, null::uuid,
              ${state.connectionId}::uuid, 1::bigint, ${encrypted("stolen")}, null::timestamptz,
              now(), null) as persisted`,
          );
          return row!.persisted;
        },
      );
    const { owner } = await stored(state);
    expect(await settle(`${crypto.randomUUID()}:1`)).toBe(false);
    expect(await settle(`${owner}:2`)).toBe(false);
    expect(await settle("")).toBe(false);
    expect(await held.answer()).toMatchObject({ recorded: true });
    const direct = (statement: ReturnType<typeof sql>) =>
      two.db.execute(statement).then(
        () => "ran",
        (error: unknown) => nestedPostgresSqlState(error),
      );
    expect(
      await direct(sql`select opengeni_subscription_internal.resume_subscription_refresh_lease(
        'codex', ${state.accountId}::uuid, ${state.workspaceId}::uuid, ${state.connectionId}::uuid)`),
    ).toBe("42501");
  });

  // The previous release's chat, operation and Apps refreshes run the begin
  // routine, the provider call and the write in one transaction under the
  // refresh lock (`previousReleaseCodexRefresh`).
  test("the previous release and this one never send the same token together", async () => {
    // It is mid-call: this release waits, then sees that nothing is left to do.
    const state = await fixture();
    const answer = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const previousRefresh = (during: () => Promise<void>) =>
      previousReleaseCodexRefresh(
        two.db,
        { ...state.identity, ...state.lease },
        async (tx, credential) => {
          await during();
          const [row] = await rawRows<{ persisted: boolean }>(
            tx,
            sql`select opengeni_private.persist_subscription_core_refresh_with_plan('codex',
              ${state.accountId}::uuid, ${state.workspaceId}::uuid,
              ${state.identity.sessionId}::uuid, ${state.identity.turnId}::uuid,
              ${state.connectionId}::uuid, ${credential.refreshGeneration}::bigint,
              ${encrypted("previous")}, now() + interval '1 hour', now(), null) as persisted`,
          );
          return { generation: credential.refreshGeneration, persisted: row!.persisted };
        },
      );
    const previous = previousRefresh(async () => {
      asked.resolve();
      await answer.promise;
    });
    await asked.promise;
    let sent = 0;
    const current = refresh(one, state, async () => (sent++, tokens("2")));
    await Bun.sleep(300);
    expect(sent).toBe(0);
    answer.resolve();
    expect(await previous).toEqual({
      status: "completed",
      value: { generation: 1, persisted: true },
    });
    expect((await current).kind).toBe("superseded");
    expect(sent).toBe(0);

    // This release is mid-call: the previous one waits and gets the new token.
    let early: ReturnType<typeof previousRefresh> | undefined;
    let began = false;
    const outcome = await refresh(
      one,
      state,
      async () => {
        early = previousRefresh(async () => void (began = true));
        await Bun.sleep(400);
        expect(began).toBe(false);
        return tokens("3");
      },
      2,
    );
    expect(outcome.kind).toBe("refreshed");
    expect(await early).toMatchObject({ status: "completed", value: { generation: 3 } });
  });

  test("the previous release's administrator read refuses a leased connection only when about to refresh it", async () => {
    const state = await fixture();
    const administration = await resolveSubscriptionAdministration({
      accountId: state.accountId,
      subjectId: state.subjectId,
    });
    const previousRead = (locking: boolean) =>
      withRlsContext(two.db, { accountId: state.accountId, workspaceId: null }, async (tx) => {
        await setSubscriptionAdministrationSubject(tx, administration);
        if (locking)
          await tx.execute(sql`select pg_advisory_xact_lock(
            hashtextextended(${`subscription-refresh:${state.connectionId}`}, 0))`);
        return await rawRows<{ generation: number }>(
          tx,
          sql`select refresh_generation::int as generation from subscription_connections
            where id = ${state.connectionId}::uuid`,
        );
      }).then(
        (rows) => rows.map((row) => row.generation),
        (error: unknown) => nestedPostgresSqlState(error),
      );
    const held = heldRefresh(one, state, "2");
    await held.claimed;
    // A passing "busy", never a missing or refused connection.
    expect(await previousRead(true)).toBe("55P03");
    expect(await previousRead(false)).toEqual([1]);
    await held.answer();
    expect(await previousRead(true)).toEqual([2]);
  });

  test("after a rollback, a lease nobody settled blocks nothing once it ran out", async () => {
    const state = await fixture();
    const abandoned = heldRefresh(one, state, "late");
    await abandoned.claimed;
    await expire(state);
    expect(
      await previousReleaseCodexRefresh(
        two.db,
        { ...state.identity, ...state.lease },
        async (_tx, credential) => credential.refreshGeneration,
      ),
    ).toEqual({ status: "completed", value: 1 });
    await abandoned.answer();
  });

  test("refuses to run inside a transaction", async () => {
    const state = await fixture();
    const outcome = await one.db.transaction((tx) =>
      refresh({ db: tx } as unknown as DbClient, state, async () => tokens("2")),
    );
    expect(outcome).toMatchObject({ kind: "error" });
    expect(String((outcome as { error: unknown }).error)).toContain(
      "cannot run inside a transaction",
    );
  });
});
