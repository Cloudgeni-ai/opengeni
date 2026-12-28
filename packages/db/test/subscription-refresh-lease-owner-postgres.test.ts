import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CodexReloginRequired } from "@opengeni/codex";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, refreshSubscriptionCoreCodexCredential, type DbClient } from "../src";
import { decryptEnvironmentValue, encryptEnvironmentValue } from "../src/environment-crypto";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { settleSubscriptionRefreshes } from "../src/subscription-core/background-refresh";
import { withSubscriptionRefreshLease } from "../src/subscription-core/refresh-lease";
import { SUBSCRIPTION_CORE_CODEX } from "../src/subscription-core-codex-adapter";
import { claimSubscriptionCoreTurnRefresh } from "../src/subscription-core-placement-world";
import {
  ownerlessRefreshFixture,
  ownerlessRefreshKey,
  ownerlessRefreshSettings,
} from "./fixtures/ownerless-codex-refresh";

// As in production: the lease routines run as a table owner that is no
// superuser and is bound by FORCE RLS. A superuser owner would pass even if a
// policy hid the connection from them.

const real = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let owned: OwnerMigratedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  if (!real) return;
  const acquired = await acquireOwnerMigratedTestDatabase("subscription-refresh-owner");
  if (!acquired) throw new Error("Real PostgreSQL required");
  owned = acquired;
  await migrate(owned.ownerUrl);
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 2, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await settleSubscriptionRefreshes();
  await client?.close();
  await owned?.release();
}, 180_000);

type Fixture = Awaited<ReturnType<typeof ownerlessRefreshFixture>>;
const fixture = () => ownerlessRefreshFixture({ admin: owned.admin, client }, true);

const refresh = (
  state: Fixture,
  provider: () => Promise<{ accessToken: string; refreshToken: string; idToken: string }>,
) =>
  refreshSubscriptionCoreCodexCredential(
    client.db,
    ownerlessRefreshSettings,
    state.identity,
    state.lease,
    1,
    { refresh: provider },
  );

async function stored(state: Fixture) {
  const [row] = await owned.admin<
    {
      status: string;
      credential: string;
      generation: number;
      owner: string | null;
      failures: number;
      seconds: number | null;
    }[]
  >`select status, credential_encrypted as credential, refresh_generation::int as generation,
      refresh_lease_owner::text as owner, refresh_lease_failures as failures,
      extract(epoch from refresh_lease_expires_at - clock_timestamp())::float8 as seconds
    from subscription_connections where id = ${state.connectionId}::uuid`;
  return row!;
}

describe.skipIf(!real)("subscription refresh lease under an owner without superuser rights", () => {
  test("claims, renews while the provider answers, stores the new token and releases", async () => {
    const [owner] = await owned.admin<{ superuser: boolean; bypass: boolean }[]>`
      select r.rolsuper as superuser, r.rolbypassrls as bypass
      from pg_class c join pg_roles r on r.oid = c.relowner
      where c.oid = 'public.subscription_connections'::regclass`;
    expect(owner).toEqual({ superuser: false, bypass: false });

    const state = await fixture();
    // The lease itself, because Codex gives up on a request after five seconds.
    const outcome = await withSubscriptionRefreshLease(
      client.db,
      {
        provider: SUBSCRIPTION_CORE_CODEX.adapter.provider,
        accountId: state.accountId,
        workspaceId: state.workspaceId,
        connectionId: state.connectionId,
      },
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
          expect((await stored(state)).owner).not.toBeNull();
          // Without a renewal every five seconds, 53 seconds would be left.
          await Bun.sleep(7_000);
          expect((await stored(state)).seconds!).toBeGreaterThan(54);
          return encryptEnvironmentValue(
            ownerlessRefreshKey,
            JSON.stringify({ access_token: "access-2", refresh_token: "refresh-2" }),
          );
        },
        record: (settle, credentialEncrypted) =>
          settle.persist({
            credentialEncrypted,
            expiresAt: new Date(Date.now() + 3_600_000),
            refreshedAt: new Date(),
            planType: null,
          }),
      },
    );
    expect(outcome).toMatchObject({ status: "completed" });
    const after = await stored(state);
    expect(after).toMatchObject({ status: "active", generation: 2, owner: null, failures: 0 });
    expect(
      JSON.parse(decryptEnvironmentValue(ownerlessRefreshKey, after.credential)),
    ).toMatchObject({ refresh_token: "refresh-2" });
  }, 60_000);

  test("a chat turn stores its new token; an attempt without an answer releases with a pause; a refusal asks for a new sign-in", async () => {
    const turn = await fixture();
    expect(
      await refresh(turn, async () => ({
        accessToken: "access-2",
        refreshToken: "refresh-2",
        idToken: "synthetic-id",
      })),
    ).toMatchObject({ kind: "refreshed", refreshGeneration: 2 });
    expect(await stored(turn)).toMatchObject({ generation: 2, owner: null, failures: 0 });

    const silent = await fixture();
    const outcome = await refresh(silent, async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    });
    expect(outcome.kind).toBe("error");
    expect(await stored(silent)).toMatchObject({
      status: "active",
      generation: 1,
      owner: null,
      failures: 1,
    });

    const refused = await fixture();
    expect(
      await refresh(refused, async () => {
        throw new CodexReloginRequired("invalid_grant");
      }),
    ).toMatchObject({ kind: "relogin", marked: true });
    expect(await stored(refused)).toMatchObject({ status: "needs_relogin", owner: null });
  }, 60_000);
});
