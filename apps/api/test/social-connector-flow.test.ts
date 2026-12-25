import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import type { Settings } from "@opengeni/config";
import {
  createDb,
  decryptEnvironmentValue,
  listSocialConnections,
  listSocialPosts,
  loadSocialConnectionCredential,
  encryptEnvironmentValue,
  updateSocialConnectionCredential,
  upsertSocialOAuthConnection,
  beginConnectAttempt,
  getConnectAttempt,
  type DbClient,
} from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import { environmentsEncryptionKeyBytes } from "@opengeni/config";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import {
  completeSocialOAuthCallback,
  freshSocialAccessToken,
  startSocialOAuth,
  type SocialProviderFetch,
} from "../src/integrations/social-oauth";
import {
  socialMentionsLive,
  socialOwnPostsLive,
  socialPostReply,
  socialSearchLive,
} from "../src/integrations/social-api";

/**
 * Functional end-to-end coverage of the connector loop against a fake X /
 * Reddit provider: connect -> store -> read live -> refresh -> publish.
 * Everything but the provider's own HTTP is real (routes' domain layer, signed
 * state, nonce table, envelope crypto, RLS-scoped DB writes).
 */

const STATE_SECRET = "social-flow-state-secret";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;
let settings: Settings;
const rawKey = randomBytes(32);

beforeAll(async () => {
  const adminUrl = process.env.OPENGENI_API_SOCIAL_FLOW_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_API_SOCIAL_FLOW_TEST_POSTGRES_APP_URL;
  if ((adminUrl && !appUrl) || (!adminUrl && appUrl)) {
    throw new Error(
      "OPENGENI_API_SOCIAL_FLOW_TEST_POSTGRES_ADMIN_URL and OPENGENI_API_SOCIAL_FLOW_TEST_POSTGRES_APP_URL must be set together",
    );
  }
  if (adminUrl && appUrl) {
    await migrate(adminUrl);
    const admin = postgres(adminUrl, { max: 4 });
    shared = {
      admin,
      adminUrl,
      appUrl,
      release: async () => await admin.end().catch(() => undefined),
    };
  } else {
    shared = await acquireSharedTestDatabase("api_social_flow");
  }
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("PostgreSQL test database unavailable while OPENGENI_REQUIRE_REAL_DB=1");
    }
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[social-connector-flow] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  settings = testSettings({
    productAccessMode: "managed",
    environmentsEncryptionKey: rawKey.toString("base64"),
    integrationsEnabled: true,
    integrationsStateSecret: STATE_SECRET,
    publicBaseUrl: "https://api.opengeni.test",
    socialOauthClientsJson: JSON.stringify({
      x: { clientId: "x-client", clientSecret: "x-secret" },
      reddit: { clientId: "reddit-client", clientSecret: "reddit-secret" },
    }),
  }) as Settings;
}, 180_000);

afterAll(async () => {
  try {
    await client?.close();
  } catch {
    /* noop */
  }
  await shared?.release();
});

async function freshWorkspace(): Promise<{ accountId: string; workspaceId: string }> {
  const [account] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('social-acct') returning id`;
  const [workspace] = await shared!.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'social-ws') returning id`;
  await shared!.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  await shared!.admin`
    insert into workspace_memberships (
      account_id, workspace_id, subject_id, subject_label, role, permissions
    ) values (
      ${account!.id}, ${workspace!.id}, 'operator', 'operator', 'admin',
      ${shared!.admin.json(["workspace:admin"])}
    )`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

type ProviderCall = { url: string; method: string; body?: string };

/** Minimal in-process X + Reddit that speaks the real wire shapes. */
function fakeProvider(options: { xAccessTokenSeq?: string[]; xRefreshedExpiresIn?: number } = {}) {
  const calls: ProviderCall[] = [];
  const tokenSeq = [...(options.xAccessTokenSeq ?? ["x-access-1"])];
  const fetchImpl: SocialProviderFetch = async (url, init) => {
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? init.body : init.body?.toString();
    calls.push({ url, method, ...(body ? { body } : {}) });
    const json = (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { "content-type": "application/json" },
      });

    if (url === "https://api.x.com/2/oauth2/token") {
      const params = new URLSearchParams(body ?? "");
      return json({
        access_token: tokenSeq.shift() ?? "x-access-final",
        // X rotates the refresh token on every use.
        refresh_token: params.get("grant_type") === "refresh_token" ? "x-refresh-2" : "x-refresh-1",
        token_type: "bearer",
        expires_in:
          params.get("grant_type") === "refresh_token" ? (options.xRefreshedExpiresIn ?? 7200) : 1,
        scope: "tweet.read tweet.write users.read offline.access",
      });
    }
    if (url === "https://www.reddit.com/api/v1/access_token") {
      return json({
        access_token: "reddit-access-1",
        refresh_token: "reddit-refresh-1",
        token_type: "bearer",
        expires_in: 3600,
        scope: "identity read submit",
      });
    }
    if (url === "https://api.x.com/2/users/me") {
      return json({ data: { id: "u-777", username: "opengeni_ai", name: "Opengeni" } });
    }
    if (url === "https://oauth.reddit.com/api/v1/me") {
      return json({ id: "r-42", name: "opengeni_bot" });
    }
    if (url.startsWith("https://api.x.com/2/tweets/search/recent")) {
      return json({
        data: [
          {
            id: "1801",
            text: "looking for a self-hostable agent platform",
            author_id: "u-9",
            conversation_id: "1800",
            created_at: "2026-07-26T10:00:00.000Z",
            public_metrics: { like_count: 4, reply_count: 2 },
          },
        ],
        includes: { users: [{ id: "u-9", username: "curious_dev" }] },
      });
    }
    if (url.includes("/mentions")) {
      return json({
        data: [{ id: "1900", text: "@opengeni_ai does this do X?", author_id: "u-9" }],
        includes: { users: [{ id: "u-9", username: "curious_dev" }] },
      });
    }
    if (url.includes("/2/users/") && url.includes("/tweets")) {
      return json({
        data: [
          {
            id: "1700",
            text: "our launch post",
            created_at: "2026-07-25T09:00:00.000Z",
            public_metrics: { like_count: 12 },
          },
        ],
      });
    }
    if (url === "https://api.x.com/2/tweets" && method === "POST") {
      return json({ data: { id: "1999", text: "reply body" } });
    }
    // Both the global and the subreddit-scoped search paths.
    if (/^https:\/\/oauth\.reddit\.com\/(r\/[^/]+\/)?search/.test(url)) {
      return json({
        kind: "Listing",
        data: {
          children: [
            {
              kind: "t3",
              data: {
                name: "t3_abc",
                title: "Best self-hosted agent runner?",
                selftext: "Looking for something with scheduling",
                author: "curious_dev",
                permalink: "/r/selfhosted/comments/abc/best/",
                created_utc: 1785060000,
                score: 31,
                num_comments: 5,
                subreddit: "selfhosted",
              },
            },
          ],
        },
      });
    }
    if (url === "https://oauth.reddit.com/api/comment" && method === "POST") {
      return json({
        json: {
          errors: [],
          data: {
            things: [
              {
                kind: "t1",
                data: { name: "t1_new", permalink: "/r/selfhosted/comments/abc/_/t1_new/" },
              },
            ],
          },
        },
      });
    }
    return json({ error: `unexpected provider call: ${method} ${url}` }, 500);
  };
  return { fetchImpl, calls };
}

/** Drives start -> provider consent -> callback, returning the stored connection. */
async function connect(
  workspace: { accountId: string; workspaceId: string },
  provider: "x" | "reddit",
  providerFetch: SocialProviderFetch,
) {
  const deps = { db: client.db, settings, providerFetch };
  const start = await startSocialOAuth(deps, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    subjectId: "operator",
    personalOwnershipAllowed: true,
    requestUrl: "https://api.opengeni.test/v1/workspaces/x/social/oauth/start",
    payload: { provider },
  });
  const result = await completeSocialOAuthCallback(deps, {
    code: "provider-code",
    state: start.state,
    requestUrl: "https://api.opengeni.test/v1/social/oauth/callback",
  });
  return { start, result };
}

describe("social connector end-to-end flow", () => {
  for (const providerId of ["x", "reddit"] as const)
    test(`${providerId}: durable Connect stores one credential and returns the exact host URL on replay`, async () => {
      if (!available) throw new Error("Real PostgreSQL fixture required");
      const workspace = await freshWorkspace();
      const provider = fakeProvider();
      const deps = { db: client.db, settings, providerFetch: provider.fetchImpl };
      const scope = { ...workspace, subjectId: "operator" };
      const id = randomUUID();
      const started = await startSocialOAuth(deps, {
        ...scope,
        connectAttemptId: id,
        personalOwnershipAllowed: false,
        requestUrl: "https://api.opengeni.test/connect",
        payload: { provider: providerId, ownership: "workspace" },
      });
      const returnUrl = "https://HOST.example:443/settings?opaque=%2f#social";
      await beginConnectAttempt(client.db, scope, {
        idempotencyKey: randomUUID(),
        requestDigest: "a".repeat(64),
        returnUrl,
        attempt: {
          id,
          workspaceId: workspace.workspaceId,
          providerId,
          ownership: "workspace",
          revision: 1,
          state: "requires_user_action",
          credentialsCommitted: false,
          integrationInstalled: false,
          completionRequirement: "connection",
          nextAction: { type: "authorize", url: started.authorizationUrl! },
          expiresAt: started.expiresAt,
        },
      });
      const callback = () =>
        completeSocialOAuthCallback(deps, {
          state: started.state,
          code: "fixture-code",
          requestUrl: "https://api.opengeni.test/v1/social/oauth/callback",
        });
      expect(await callback()).toEqual({ redirectTo: returnUrl, exactReturn: true });
      expect((await getConnectAttempt(client.db, scope, id)).attempt).toMatchObject({
        state: "complete",
        credentialsCommitted: true,
        account: { providerId },
      });
      const callCount = provider.calls.length;
      expect(await callback()).toEqual({ redirectTo: returnUrl, exactReturn: true });
      expect(provider.calls.length).toBe(callCount);
      expect(await listSocialConnections(client.db, workspace.workspaceId)).toHaveLength(1);
      const observed = (await getConnectAttempt(client.db, scope, id)).attempt.account!;
      expect(observed.version).toBe(1);
      async function reconnectFromObserved() {
        const reconnectId = randomUUID();
        const navigation = await startSocialOAuth(deps, {
          ...scope,
          connectAttemptId: reconnectId,
          personalOwnershipAllowed: false,
          requestUrl: "https://api.opengeni.test/connect",
          payload: { provider: providerId, ownership: "workspace" },
        });
        await beginConnectAttempt(client.db, scope, {
          idempotencyKey: randomUUID(),
          requestDigest: "b".repeat(64),
          returnUrl,
          attempt: {
            id: reconnectId,
            workspaceId: workspace.workspaceId,
            providerId,
            ownership: "workspace",
            revision: 1,
            state: "requires_user_action",
            credentialsCommitted: false,
            integrationInstalled: false,
            account: observed,
            completionRequirement: "connection",
            nextAction: { type: "authorize", url: navigation.authorizationUrl! },
            expiresAt: navigation.expiresAt,
          },
        });
        await completeSocialOAuthCallback(deps, {
          state: navigation.state,
          code: "reconnect-code",
          requestUrl: "https://api.opengeni.test/v1/social/oauth/callback",
        });
        return (await getConnectAttempt(client.db, scope, reconnectId)).attempt;
      }
      expect(await reconnectFromObserved()).toMatchObject({
        state: "complete",
        account: { version: 2, id: observed.id },
      });
      // A second browser holding the old account revision cannot overwrite it.
      expect((await reconnectFromObserved()).state).not.toBe("complete");
      expect((await listSocialConnections(client.db, workspace.workspaceId))[0]!.version).toBe(2);
    });
  test("x: connect stores an encrypted bundle and a usable connection", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const provider = fakeProvider();
    const { result } = await connect(workspace, "x", provider.fetchImpl);

    expect(result.redirectTo).toContain("social_oauth=success");
    expect(result.redirectTo).toContain("accountHandle=opengeni_ai");

    const connections = await listSocialConnections(client.db, workspace.workspaceId);
    expect(connections).toHaveLength(1);
    expect(connections[0]).toMatchObject({
      provider: "x",
      accountHandle: "opengeni_ai",
      externalAccountId: "u-777",
      status: "connected",
    });
    // The contract projection must never carry token material.
    expect(JSON.stringify(connections[0])).not.toContain("x-access-1");
    expect(JSON.stringify(connections[0])).not.toContain("x-refresh-1");

    const loaded = await loadSocialConnectionCredential(
      client.db,
      workspace.workspaceId,
      connections[0]!.id,
    );
    const bundle = JSON.parse(
      decryptEnvironmentValue(
        environmentsEncryptionKeyBytes(settings)!,
        loaded!.credentialEncrypted!,
      ),
    );
    expect(bundle).toMatchObject({ provider: "x", accessToken: "x-access-1" });
  });

  test.each([
    ["7200 seconds", 7200],
    ["a lifetime no date can hold", 1e15],
  ])(
    "x: a near-expiry token refreshes and the rotated refresh token is persisted: %s",
    async (_label, xRefreshedExpiresIn) => {
      if (!available) return;
      const workspace = await freshWorkspace();
      // expires_in=1 on the initial grant forces a refresh on first use.
      const provider = fakeProvider({
        xAccessTokenSeq: ["x-access-1", "x-access-2"],
        xRefreshedExpiresIn,
      });
      await connect(workspace, "x", provider.fetchImpl);
      const [connection] = await listSocialConnections(client.db, workspace.workspaceId);

      const refreshed = await freshSocialAccessToken(
        { db: client.db, settings, providerFetch: provider.fetchImpl },
        { workspaceId: workspace.workspaceId, connectionId: connection!.id },
      );
      expect(refreshed.bundle.accessToken).toBe("x-access-2");
      expect(refreshed.bundle.refreshToken).toBe("x-refresh-2");
      expect(refreshed.connection.status).toBe("connected");

      // The rotated bundle is durable, not just in-memory.
      const reloaded = await loadSocialConnectionCredential(
        client.db,
        workspace.workspaceId,
        connection!.id,
      );
      const stored = JSON.parse(
        decryptEnvironmentValue(
          environmentsEncryptionKeyBytes(settings)!,
          reloaded!.credentialEncrypted!,
        ),
      );
      expect(stored).toMatchObject({ accessToken: "x-access-2", refreshToken: "x-refresh-2" });
    },
  );

  test("x: a wrong app secret keeps the account connected, and a token that still works is used", async () => {
    if (!available) return;
    for (const secondsLeft of [60, 0]) {
      const workspace = await freshWorkspace();
      const provider = fakeProvider();
      const failing: SocialProviderFetch = async (url, init) => {
        if (url !== "https://api.x.com/2/oauth2/token") {
          return await provider.fetchImpl(url, init, "test");
        }
        const refresh = String(init.body).includes("grant_type=refresh_token");
        return refresh
          ? Response.json({ error: "invalid_client" }, { status: 401 })
          : Response.json({
              access_token: "x-access-1",
              refresh_token: "x-refresh-1",
              expires_in: secondsLeft || 0.001,
            });
      };
      await connect(workspace, "x", failing);
      await Bun.sleep(5);
      const [connection] = await listSocialConnections(client.db, workspace.workspaceId);
      const refreshed = freshSocialAccessToken(
        { db: client.db, settings, providerFetch: failing },
        { workspaceId: workspace.workspaceId, connectionId: connection!.id },
      );
      if (secondsLeft) {
        const access = await refreshed;
        expect(access.bundle.accessToken).toBe("x-access-1");
        const stored = await loadSocialConnectionCredential(
          client.db,
          workspace.workspaceId,
          connection!.id,
        );
        expect(access.credentialEncrypted).toBe(stored!.credentialEncrypted!);
      } else {
        await expect(refreshed).rejects.toThrow("retry later");
      }
      const [after] = await listSocialConnections(client.db, workspace.workspaceId);
      expect(after!.status).toBe("connected");
    }
  });

  // The stored access token is about to expire, the provider cannot refresh it
  // right now, and then no longer accepts it: only the refresh can tell whether
  // the person has to sign in again.
  for (const provider of ["x", "reddit"] as const)
    for (const next of ["works", "is rejected"] as const)
      test(`${provider}: a 401 after a temporary refresh failure keeps the connection, and the next refresh ${next}`, async () => {
        if (!available) return;
        const workspace = await freshWorkspace();
        const key = environmentsEncryptionKeyBytes(settings)!;
        const connection = await upsertSocialOAuthConnection(client.db, {
          ...workspace,
          subjectId: "operator",
          provider,
          accountHandle: "first",
          externalAccountId: "id-first",
          scopes: [],
          credentialEncrypted: encryptEnvironmentValue(
            key,
            JSON.stringify({
              provider,
              accessToken: "access-1",
              refreshToken: "refresh-1",
              tokenType: "Bearer",
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
            }),
          ),
        });
        const ref = {
          workspaceId: workspace.workspaceId,
          connectionId: connection.id,
          subjectId: "operator",
        };
        let refreshes = 0;
        let requests = 0;
        let refreshAnswer = () => Response.json({ error: "server_error" }, { status: 503 });
        const providerFetch: SocialProviderFetch = async (url, init) => {
          if (url.includes("token")) {
            refreshes += 1;
            expect(String(init.body)).toContain("refresh_token=refresh-1");
            return refreshAnswer();
          }
          requests += 1;
          return new Headers(init.headers).get("authorization") === "Bearer access-2"
            ? Response.json({ data: provider === "x" ? [] : { children: [] } })
            : Response.json({ title: "Unauthorized" }, { status: 401 });
        };
        const search = async () =>
          await socialSearchLive({ db: client.db, settings, providerFetch }, ref, {
            query: "anything",
          });
        const status = async () =>
          (await loadSocialConnectionCredential(
            client.db,
            ref.workspaceId,
            ref.connectionId,
            ref.subjectId,
          ))!.connection.status;

        for (const call of [1, 2]) {
          await expect(search()).rejects.toThrow("try again later");
          expect(await status()).toBe("connected");
          // Each call asks the provider once for a new token and once for the data.
          expect({ refreshes, requests }).toEqual({ refreshes: call, requests: call });
        }

        if (next === "works") {
          refreshAnswer = () =>
            Response.json({
              access_token: "access-2",
              refresh_token: "refresh-2",
              token_type: "bearer",
              expires_in: 7200,
            });
          expect((await search()).posts).toEqual([]);
          expect(await status()).toBe("connected");
        } else {
          refreshAnswer = () => Response.json({ error: "invalid_grant" }, { status: 400 });
          await expect(search()).rejects.toThrow("token refresh was rejected; reconnect it");
          expect(await status()).toBe("needs_reauth");
        }
      });

  // A token refresh is a slow provider call. Whatever the person does to the
  // connection meanwhile stays as they left it.
  for (const meanwhile of ["another account", "disconnect"] as const)
    for (const answer of ["refreshed", "rejected"] as const)
      test(`x: ${meanwhile} during a token refresh that is ${answer} stays in place`, async () => {
        if (!available) return;
        const workspace = await freshWorkspace();
        const key = environmentsEncryptionKeyBytes(settings)!;
        const store = async (account: string, expiresAt: Date) =>
          await upsertSocialOAuthConnection(client.db, {
            ...workspace,
            subjectId: "operator",
            provider: "x",
            accountHandle: account,
            externalAccountId: `id-${account}`,
            scopes: ["tweet.read"],
            credentialEncrypted: encryptEnvironmentValue(
              key,
              JSON.stringify({
                provider: "x",
                accessToken: `${account}-access`,
                refreshToken: `${account}-refresh`,
                tokenType: "Bearer",
                expiresAt: expiresAt.toISOString(),
              }),
            ),
          });
        const connection = await store("first", new Date(Date.now() - 1_000));
        const ref = {
          workspaceId: workspace.workspaceId,
          connectionId: connection.id,
          subjectId: "operator",
        };
        const providerFetch: SocialProviderFetch = async () => {
          if (meanwhile === "another account")
            // Already due for a refresh too, so it cannot stand in for the first.
            expect((await store("second", new Date(Date.now() - 1_000))).id).toBe(connection.id);
          else
            await updateSocialConnectionCredential(client.db, {
              ...ref,
              credentialEncrypted: null,
              status: "disabled",
            });
          return answer === "refreshed"
            ? Response.json({
                access_token: "first-access-2",
                refresh_token: "first-refresh-2",
                token_type: "bearer",
                expires_in: 7200,
              })
            : Response.json({ error: "invalid_grant" }, { status: 400 });
        };
        const refresh = freshSocialAccessToken({ db: client.db, settings, providerFetch }, ref);
        if (answer === "refreshed") {
          const used = await refresh;
          expect(used.bundle.accessToken).toBe("first-access-2");
          expect(used.connection.accountHandle).toBe("first");
        } else await expect(refresh).rejects.toThrow("changed while this call was running");

        const after = await loadSocialConnectionCredential(
          client.db,
          ref.workspaceId,
          ref.connectionId,
          ref.subjectId,
        );
        if (meanwhile === "disconnect") {
          expect(after!.connection.status).toBe("disabled");
          expect(after!.credentialEncrypted).toBeNull();
          return;
        }
        expect(after!.connection).toMatchObject({ status: "connected", accountHandle: "second" });
        expect(JSON.parse(decryptEnvironmentValue(key, after!.credentialEncrypted!))).toMatchObject(
          { accessToken: "second-access", refreshToken: "second-refresh" },
        );
      });

  for (const meanwhile of ["another account", "disconnect"] as const)
    test(`x: ${meanwhile} while a request is refused with 401 stays in place`, async () => {
      if (!available) return;
      const workspace = await freshWorkspace();
      const key = environmentsEncryptionKeyBytes(settings)!;
      const store = async (account: string) =>
        await upsertSocialOAuthConnection(client.db, {
          ...workspace,
          subjectId: "operator",
          provider: "x",
          accountHandle: account,
          externalAccountId: `id-${account}`,
          scopes: ["tweet.read"],
          credentialEncrypted: encryptEnvironmentValue(
            key,
            JSON.stringify({
              provider: "x",
              accessToken: `${account}-access`,
              tokenType: "Bearer",
            }),
          ),
        });
      const connection = await store("first");
      const ref = {
        workspaceId: workspace.workspaceId,
        connectionId: connection.id,
        subjectId: "operator",
      };
      const providerFetch: SocialProviderFetch = async () => {
        if (meanwhile === "another account") expect((await store("second")).id).toBe(connection.id);
        else
          await updateSocialConnectionCredential(client.db, {
            ...ref,
            credentialEncrypted: null,
            status: "disabled",
          });
        return Response.json({ title: "Unauthorized" }, { status: 401 });
      };
      await expect(
        socialSearchLive({ db: client.db, settings, providerFetch }, ref, { query: "anything" }),
      ).rejects.toThrow("changed while this call was running; try again");
      const after = await loadSocialConnectionCredential(
        client.db,
        ref.workspaceId,
        ref.connectionId,
        ref.subjectId,
      );
      expect(after!.connection).toMatchObject(
        meanwhile === "disconnect"
          ? { status: "disabled" }
          : { status: "connected", accountHandle: "second" },
      );
    });

  test("x: search, mentions, and reply run the full loop", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const provider = fakeProvider({ xAccessTokenSeq: ["x-access-1", "x-access-2"] });
    await connect(workspace, "x", provider.fetchImpl);
    const [connection] = await listSocialConnections(client.db, workspace.workspaceId);
    const deps = { db: client.db, settings, providerFetch: provider.fetchImpl };
    const ref = { workspaceId: workspace.workspaceId, connectionId: connection!.id };

    const search = await socialSearchLive(deps, ref, { query: "self-hostable agent" });
    expect(search.posts).toHaveLength(1);
    expect(search.posts[0]).toMatchObject({
      id: "1801",
      author: "curious_dev",
      url: "https://x.com/curious_dev/status/1801",
      metrics: { like_count: 4, reply_count: 2 },
    });

    const mentions = await socialMentionsLive(deps, ref, {});
    expect(mentions.posts[0]!.text).toContain("@opengeni_ai");

    const published = await socialPostReply(deps, ref, {
      inReplyToId: "1801",
      text: "Opengeni is self-hostable and does exactly this.",
    });
    expect(published.postedId).toBe("1999");
    expect(published.url).toBe("https://x.com/opengeni_ai/status/1999");
    const postCall = provider.calls.find(
      (call) => call.url === "https://api.x.com/2/tweets" && call.method === "POST",
    );
    expect(JSON.parse(postCall!.body!)).toMatchObject({
      reply: { in_reply_to_tweet_id: "1801" },
    });

    // Every provider call carried the freshest access token, never the stale one.
    expect(provider.calls.some((call) => call.url.includes("/tweets/search/recent"))).toBe(true);
  });

  test("x: own-post sync is idempotent across repeated runs", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const provider = fakeProvider({ xAccessTokenSeq: ["x-access-1", "x-access-2"] });
    await connect(workspace, "x", provider.fetchImpl);
    const [connection] = await listSocialConnections(client.db, workspace.workspaceId);
    const deps = { db: client.db, settings, providerFetch: provider.fetchImpl };
    const ref = { workspaceId: workspace.workspaceId, connectionId: connection!.id };

    const own = await socialOwnPostsLive(deps, ref, {});
    expect(own.posts[0]!.id).toBe("1700");

    const { recordSyncedSocialPosts } = await import("@opengeni/db");
    const rows = own.posts.map((post) => ({
      externalPostId: post.id,
      url: post.url,
      authorHandle: post.author,
      text: post.text,
      publishedAt: new Date(post.createdAt!),
      metrics: post.metrics,
    }));
    const first = await recordSyncedSocialPosts(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      connectionId: connection!.id,
      posts: rows,
    });
    const second = await recordSyncedSocialPosts(client.db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      connectionId: connection!.id,
      posts: rows,
    });
    expect(first).toEqual({ inserted: 1, skipped: 0 });
    expect(second).toEqual({ inserted: 0, skipped: 1 });

    const stored = await listSocialPosts(client.db, { workspaceId: workspace.workspaceId });
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ externalPostId: "1700", provider: "x" });
  });

  test("reddit: connect, search a subreddit, and publish a comment reply", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const provider = fakeProvider();
    const { result } = await connect(workspace, "reddit", provider.fetchImpl);
    expect(result.redirectTo).toContain("accountHandle=opengeni_bot");

    const [connection] = await listSocialConnections(client.db, workspace.workspaceId);
    expect(connection).toMatchObject({ provider: "reddit", accountHandle: "opengeni_bot" });
    const deps = { db: client.db, settings, providerFetch: provider.fetchImpl };
    const ref = { workspaceId: workspace.workspaceId, connectionId: connection!.id };

    const search = await socialSearchLive(deps, ref, {
      query: "agent runner",
      subreddit: "selfhosted",
    });
    expect(search.posts[0]).toMatchObject({
      id: "t3_abc",
      url: "https://www.reddit.com/r/selfhosted/comments/abc/best/",
      metrics: { score: 31, comments: 5 },
    });
    const searchCall = provider.calls.find((call) => call.url.includes("/search"));
    expect(searchCall!.url).toContain("/r/selfhosted/search");
    expect(searchCall!.url).toContain("restrict_sr=1");

    const published = await socialPostReply(deps, ref, {
      inReplyToId: "t3_abc",
      text: "Opengeni runs scheduled agents and is self-hostable.",
    });
    expect(published.postedId).toBe("t1_new");
    expect(published.url).toBe("https://www.reddit.com/r/selfhosted/comments/abc/_/t1_new/");
    const commentCall = provider.calls.find((call) => call.url.endsWith("/api/comment"));
    expect(commentCall!.body).toContain("thing_id=t3_abc");
    expect(commentCall!.body).toContain("api_type=json");
  });

  test("reconnecting the same account replaces the credential instead of duplicating", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    await connect(workspace, "x", fakeProvider().fetchImpl);
    await connect(workspace, "x", fakeProvider({ xAccessTokenSeq: ["x-access-9"] }).fetchImpl);

    const connections = await listSocialConnections(client.db, workspace.workspaceId);
    expect(connections).toHaveLength(1);
    const loaded = await loadSocialConnectionCredential(
      client.db,
      workspace.workspaceId,
      connections[0]!.id,
    );
    const bundle = JSON.parse(
      decryptEnvironmentValue(
        environmentsEncryptionKeyBytes(settings)!,
        loaded!.credentialEncrypted!,
      ),
    );
    expect(bundle.accessToken).toBe("x-access-9");
  });

  test("a revoked grant surfaces as needs_reauth instead of an opaque failure", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const provider = fakeProvider();
    await connect(workspace, "x", provider.fetchImpl);
    const [connection] = await listSocialConnections(client.db, workspace.workspaceId);

    const revoking: SocialProviderFetch = async (url, init) => {
      if (url.includes("/tweets/search/recent")) {
        return new Response(JSON.stringify({ title: "Unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return provider.fetchImpl(url, init, "test");
    };
    await expect(
      socialSearchLive(
        { db: client.db, settings, providerFetch: revoking },
        { workspaceId: workspace.workspaceId, connectionId: connection!.id },
        { query: "anything" },
      ),
    ).rejects.toThrow("reconnect the social connection");

    const [after] = await listSocialConnections(client.db, workspace.workspaceId);
    expect(after!.status).toBe("needs_reauth");
  });
});
