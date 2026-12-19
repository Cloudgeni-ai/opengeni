import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import type { Settings } from "@opengeni/config";
import {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  signDelegatedAccessToken,
  type Permission,
} from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createDb,
  deleteWorkspace,
  listConnectionsMetadata,
  loadConnectionCredentialForBroker,
  refreshOAuthConnectionCredential,
  type DbClient,
} from "@opengeni/db";
import { createSignedState, readSignedState } from "@opengeni/github";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";

import { createApp } from "../src/app";
import { resolveOAuthStateReference } from "../src/integrations/oauth-state-reference";

// Custom API sign-in (docs/capabilities.md, "Custom API sign-in"): admin-only
// app settings with a write-only secret, a signed owner-bound PKCE start, a
// callback that re-checks its owner before any credential is written, and a
// Connection that refreshes with its own stored client.

const DELEGATION_SECRET = "custom-api-oauth-delegation";
const STATE_SECRET = "custom-api-oauth-state";
const EDGE_ACCESS_KEY = "custom-api-oauth-edge";
const CLIENT_SECRET = "custom-api-client-secret-value";
// Loopback literals: the test environment allows them and needs no DNS.
const AUTHORIZE_URL = "http://127.0.0.1:9/oauth2/v2.0/authorize";
const TOKEN_URL = "http://127.0.0.1:9/oauth2/v2.0/token";
const PROVIDER_DOMAIN = "api.internal.example";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;
let settings: Settings;
const workspaceIds: string[] = [];

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("custom_api_oauth");
  if (!shared) {
    available = false;
    console.warn("[custom-api-oauth] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  settings = testSettings({
    productAccessMode: "managed",
    delegationSecret: DELEGATION_SECRET,
    authRequired: true,
    accessKey: EDGE_ACCESS_KEY,
    environmentsEncryptionKey: randomBytes(32).toString("base64"),
    integrationsEnabled: true,
    integrationsStateSecret: STATE_SECRET,
    publicBaseUrl: "http://127.0.0.1:8000",
    webBaseUrl: "http://127.0.0.1:3000",
  }) as Settings;
}, 180_000);

afterAll(async () => {
  for (const workspaceId of workspaceIds) {
    await deleteWorkspace(client.db, workspaceId).catch(() => undefined);
  }
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function freshWorkspace() {
  const subjectId = `user:custom-api-oauth-${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `custom-api-oauth-account-${crypto.randomUUID()}`,
    accountName: "Custom API OAuth account",
    workspaceExternalSource: "test",
    workspaceExternalId: `custom-api-oauth-workspace-${crypto.randomUUID()}`,
    workspaceName: "Custom API OAuth workspace",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  workspaceIds.push(grant.workspaceId);
  return { accountId: grant.accountId, workspaceId: grant.workspaceId, subjectId };
}
type Workspace = Awaited<ReturnType<typeof freshWorkspace>>;

const ADMIN: Permission[] = [
  "workspace:read",
  "connections:read",
  "connections:write",
  "capabilities:manage",
];
const MEMBER: Permission[] = ["workspace:read", "connections:read", "connections:write"];

async function headers(
  workspace: Workspace,
  permissions: Permission[],
  principalKind: "human_session" | "service" = "human_session",
): Promise<Record<string, string>> {
  return {
    authorization: `Bearer ${await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId: workspace.subjectId,
      permissions,
      principalKind,
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    })}`,
    "content-type": "application/json",
    "x-opengeni-access-key": EDGE_ACCESS_KEY,
    [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
  };
}

type TokenRequest = { url: string; body: URLSearchParams; authorization: string | null };

function tokenFixture() {
  const requests: TokenRequest[] = [];
  let idTokenClaims: Record<string, unknown> | null = {
    iss: "https://login.microsoftonline.com/tenant-1/v2.0",
    tid: "tenant-1",
    oid: "person-1",
    sub: "pairwise-1",
    preferred_username: "person@example.test",
    name: "Example Person",
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url !== TOKEN_URL) return new Response("not found", { status: 404 });
    const body = new URLSearchParams(String(init?.body ?? ""));
    requests.push({ url, body, authorization: new Headers(init?.headers).get("authorization") });
    const idToken = idTokenClaims
      ? `e30.${Buffer.from(JSON.stringify(idTokenClaims)).toString("base64url")}.sig`
      : undefined;
    return Response.json({
      access_token: `access-${requests.length}`,
      refresh_token: `refresh-${requests.length}`,
      token_type: "Bearer",
      expires_in: 3600,
      scope: "api://example-api/access_as_user",
      ...(idToken ? { id_token: idToken } : {}),
    });
  };
  return {
    fetch,
    requests,
    setIdTokenClaims(value: Record<string, unknown> | null) {
      idTokenClaims = value;
    },
  };
}

function testApp(fixture = tokenFixture()) {
  return createApp({
    settings,
    db: client.db,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
    apiIntegrationOAuthFetch: fixture.fetch,
  } as never);
}

function appBody(overrides: Record<string, unknown> = {}) {
  return {
    authorizationUrl: AUTHORIZE_URL,
    tokenUrl: TOKEN_URL,
    clientId: "example-client-id",
    clientSecret: CLIENT_SECRET,
    tokenEndpointAuthMethod: "client_secret_post",
    scopes: ["api://example-api/access_as_user", "offline_access", "openid", "profile"],
    sendResourceParameter: false,
    ...overrides,
  };
}

async function putApp(
  workspace: Workspace,
  body: Record<string, unknown>,
  permissions: Permission[] = ADMIN,
  domain = PROVIDER_DOMAIN,
) {
  return await testApp().request(
    `/v1/workspaces/${workspace.workspaceId}/integrations/custom-oauth-apps/${encodeURIComponent(domain)}`,
    { method: "PUT", headers: await headers(workspace, permissions), body: JSON.stringify(body) },
  );
}

async function start(
  workspace: Workspace,
  payload: Record<string, unknown>,
  options: { permissions?: Permission[]; principalKind?: "human_session" | "service" } = {},
) {
  const response = await testApp().request(
    `/v1/workspaces/${workspace.workspaceId}/integrations/custom-oauth/start`,
    {
      method: "POST",
      headers: await headers(
        workspace,
        options.permissions ?? MEMBER,
        options.principalKind ?? "human_session",
      ),
      body: JSON.stringify(payload),
    },
  );
  const body = (await response.json()) as { authorizationUrl?: string };
  return { response, authorizationUrl: body.authorizationUrl ?? "" };
}

async function callback(fixture: ReturnType<typeof tokenFixture>, state: string, code = "code-1") {
  return await testApp(fixture).request(
    `/v1/integrations/provider-oauth/callback?code=${encodeURIComponent(code)}&state=${encodeURIComponent(state)}`,
  );
}

describe("custom API sign-in settings", () => {
  test("only an administrator saves them, and the client secret is never returned", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();

    const member = await putApp(workspace, appBody(), MEMBER);
    expect(member.status).toBe(403);

    const created = await putApp(workspace, appBody());
    expect(created.status).toBe(201);
    const createdText = await created.text();
    expect(createdText).not.toContain(CLIENT_SECRET);
    const saved = JSON.parse(createdText) as Record<string, unknown>;
    expect(saved).toMatchObject({
      providerDomain: PROVIDER_DOMAIN,
      clientId: "example-client-id",
      hasClientSecret: true,
      sendResourceParameter: false,
      resource: null,
      redirectUri: "http://127.0.0.1:8000/v1/integrations/provider-oauth/callback",
      version: 1,
    });
    expect(saved).not.toHaveProperty("clientSecret");

    // Members read the settings (to offer sign-in), never the secret.
    const listed = await testApp().request(
      `/v1/workspaces/${workspace.workspaceId}/integrations/custom-oauth-apps`,
      { headers: await headers(workspace, MEMBER) },
    );
    expect(listed.status).toBe(200);
    const listedText = await listed.text();
    expect(listedText).not.toContain(CLIENT_SECRET);
    expect(JSON.parse(listedText).apps).toHaveLength(1);

    // At rest the secret is ciphertext.
    const [row] = await shared!.admin<{ client_secret_encrypted: string }[]>`
      select client_secret_encrypted from custom_api_oauth_apps
      where workspace_id = ${workspace.workspaceId}`;
    expect(row!.client_secret_encrypted).not.toContain(CLIENT_SECRET);

    // A second create, or an edit of a stale version, is a conflict.
    expect((await putApp(workspace, appBody())).status).toBe(409);
    expect((await putApp(workspace, { ...appBody(), expectedVersion: 7 })).status).toBe(409);

    // An edit that leaves the secret out keeps it, for the same client only.
    const { clientSecret: _omitted, ...withoutSecret } = appBody({ scopes: ["api://x/y"] });
    const kept = await putApp(workspace, { ...withoutSecret, expectedVersion: 1 });
    expect(kept.status).toBe(200);
    expect(await kept.json()).toMatchObject({ hasClientSecret: true, version: 2 });
    const newClient = await putApp(workspace, {
      ...withoutSecret,
      clientId: "another-client",
      expectedVersion: 2,
    });
    expect(newClient.status).toBe(422);

    // Members cannot remove them either.
    const memberDelete = await testApp().request(
      `/v1/workspaces/${workspace.workspaceId}/integrations/custom-oauth-apps/${PROVIDER_DOMAIN}?expectedVersion=2`,
      { method: "DELETE", headers: await headers(workspace, MEMBER) },
    );
    expect(memberDelete.status).toBe(403);
  });

  test("refuses a built-in connector's domain and a resource toggle without a resource", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody(), ADMIN, "graph.microsoft.com")).status).toBe(422);
    expect((await putApp(workspace, appBody({ sendResourceParameter: true }))).status).toBe(400);
  });
});

describe("custom API sign-in", () => {
  test("a member signs in with their own account: signed owner state, PKCE, encrypted credential", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect(
      (await start(workspace, { providerDomain: PROVIDER_DOMAIN, ownership: "personal" })).response
        .status,
    ).toBe(404);
    expect((await putApp(workspace, appBody())).status).toBe(201);

    // Ownership is explicit, and only a person owns a personal Connection.
    expect((await start(workspace, { providerDomain: PROVIDER_DOMAIN })).response.status).toBe(422);
    expect(
      (
        await start(
          workspace,
          { providerDomain: PROVIDER_DOMAIN, ownership: "personal" },
          { principalKind: "service" },
        )
      ).response.status,
    ).toBe(422);

    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "personal",
    });
    expect(started.response.status).toBe(200);
    const url = new URL(started.authorizationUrl);
    expect(`${url.origin}${url.pathname}`).toBe(AUTHORIZE_URL);
    expect(url.searchParams.get("client_id")).toBe("example-client-id");
    expect(url.searchParams.get("redirect_uri")).toBe(
      "http://127.0.0.1:8000/v1/integrations/provider-oauth/callback",
    );
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe(
      "api://example-api/access_as_user offline_access openid profile",
    );
    expect(url.searchParams.has("resource")).toBe(false);
    expect(url.searchParams.has("client_secret")).toBe(false);
    const reference = url.searchParams.get("state")!;
    const full = readSignedState(
      (await resolveOAuthStateReference(client.db, settings, reference))!,
      STATE_SECRET,
    ) as Record<string, unknown>;
    expect(full).toMatchObject({
      kind: "custom_api_oauth",
      ownership: "personal",
      subjectId: workspace.subjectId,
      personalOwnerVerified: true,
    });

    const fixture = tokenFixture();
    const settled = await callback(fixture, reference);
    expect(settled.status).toBe(302);
    const location = new URL(settled.headers.get("location")!);
    expect(location.searchParams.get("custom_api_oauth")).toBe("success");
    expect(fixture.requests).toHaveLength(1);
    const exchange = fixture.requests[0]!.body;
    expect(exchange.get("grant_type")).toBe("authorization_code");
    expect(exchange.get("code_verifier")).toBeTruthy();
    expect(exchange.get("client_secret")).toBe(CLIENT_SECRET);
    expect(exchange.has("resource")).toBe(false);

    const connections = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    const connection = connections.find((item) => item.providerDomain === PROVIDER_DOMAIN)!;
    expect(connection).toMatchObject({
      kind: "oauth2",
      subjectId: workspace.subjectId,
      status: "active",
      grantedScopes: ["api://example-api/access_as_user"],
    });
    expect(connection.metadata).toMatchObject({
      credentialRole: "custom_api_oauth",
      credentialLabel: "Example Person",
      providerPrincipalId: "tenant-1:person-1",
    });
    expect(JSON.stringify(connection)).not.toContain(CLIENT_SECRET);
    // Another member does not see this personal Connection.
    const others = await listConnectionsMetadata(client.db, workspace.workspaceId, "user:other");
    expect(others.some((item) => item.id === connection.id)).toBe(false);

    // The state is single-use.
    const replay = await callback(fixture, reference);
    expect(new URL(replay.headers.get("location")!).searchParams.get("reason")).toBe(
      "state_invalid",
    );
    expect(fixture.requests).toHaveLength(1);

    // Refresh uses the Connection's own stored client and asks for the same scopes.
    const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: workspace.workspaceId,
      connectionId: connection.id,
      providerDomain: PROVIDER_DOMAIN,
      kind: "oauth2",
      subjectId: workspace.subjectId,
      allowSubjectOwned: true,
    });
    expect(loaded?.oauthClient).toEqual({
      source: "connection",
      clientId: "example-client-id",
      tokenEndpoint: TOKEN_URL,
    });
    const refreshes: URLSearchParams[] = [];
    const refreshed = await refreshOAuthConnectionCredential(
      loaded!,
      { providerDomain: PROVIDER_DOMAIN, kind: "oauth2", subjectScope: "user" },
      settings,
      {
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          refreshes.push(new URLSearchParams(String(init?.body)));
          return Response.json({ access_token: "refreshed", expires_in: 3600 });
        }) as unknown as typeof fetch,
      },
    );
    expect(refreshed.credential).toMatchObject({ access_token: "refreshed" });
    expect(refreshes[0]!.get("grant_type")).toBe("refresh_token");
    expect(refreshes[0]!.get("refresh_token")).toBe("refresh-1");
    expect(refreshes[0]!.get("client_id")).toBe("example-client-id");
    expect(refreshes[0]!.get("client_secret")).toBe(CLIENT_SECRET);
    expect(refreshes[0]!.get("scope")).toBe(
      "api://example-api/access_as_user offline_access openid profile",
    );
    expect(refreshes[0]!.has("resource")).toBe(false);
  });

  test("sends the resource indicator in sign-in, exchange and refresh only when turned on", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect(
      (
        await putApp(
          workspace,
          appBody({ sendResourceParameter: true, resource: "https://api.example-resource.test" }),
        )
      ).status,
    ).toBe(201);
    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "workspace",
    });
    expect(started.response.status).toBe(200);
    const url = new URL(started.authorizationUrl);
    expect(url.searchParams.get("resource")).toBe("https://api.example-resource.test/");
    const fixture = tokenFixture();
    fixture.setIdTokenClaims(null);
    const settled = await callback(fixture, url.searchParams.get("state")!);
    expect(new URL(settled.headers.get("location")!).searchParams.get("custom_api_oauth")).toBe(
      "success",
    );
    expect(fixture.requests[0]!.body.get("resource")).toBe("https://api.example-resource.test/");
    const [connection] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, null)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);
    expect(connection!.subjectId).toBeNull();
    const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: workspace.workspaceId,
      connectionId: connection!.id,
      providerDomain: PROVIDER_DOMAIN,
      kind: "oauth2",
    });
    const refreshes: URLSearchParams[] = [];
    await refreshOAuthConnectionCredential(
      loaded!,
      { providerDomain: PROVIDER_DOMAIN, kind: "oauth2", subjectScope: "workspace" },
      settings,
      {
        fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
          refreshes.push(new URLSearchParams(String(init?.body)));
          return Response.json({ access_token: "refreshed", expires_in: 3600 });
        }) as unknown as typeof fetch,
      },
    );
    expect(refreshes[0]!.get("resource")).toBe("https://api.example-resource.test/");
  });

  test("a member who loses the workspace before the callback is refused before the token request", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "personal",
    });
    await shared!.admin`
      delete from workspace_memberships
      where workspace_id = ${workspace.workspaceId} and subject_id = ${workspace.subjectId}
    `;
    const fixture = tokenFixture();
    const settled = await callback(
      fixture,
      new URL(started.authorizationUrl).searchParams.get("state")!,
    );
    const landing = new URL(settled.headers.get("location")!);
    expect(landing.searchParams.get("custom_api_oauth")).toBe("error");
    expect(landing.searchParams.get("reason")).toBe("not_authorized");
    expect(fixture.requests).toHaveLength(0);
  });

  test("a personal state without the signed owner claim never reaches the token endpoint", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "personal",
    });
    const reference = new URL(started.authorizationUrl).searchParams.get("state")!;
    const decoded = readSignedState(
      (await resolveOAuthStateReference(client.db, settings, reference))!,
      STATE_SECRET,
    ) as Record<string, unknown>;
    const { personalOwnerVerified: _dropped, ...withoutClaim } = decoded;
    const forged = createSignedState(STATE_SECRET, withoutClaim);
    const fixture = tokenFixture();
    const settled = await callback(fixture, forged);
    const landing = new URL(settled.headers.get("location")!);
    expect(landing.searchParams.get("custom_api_oauth")).toBe("error");
    expect(landing.searchParams.get("reason")).toBe("not_authorized");
    expect(fixture.requests).toHaveLength(0);
    expect(
      (await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)).filter(
        (item) => item.providerDomain === PROVIDER_DOMAIN,
      ),
    ).toHaveLength(0);
  });

  test("an app changed or removed during sign-in voids the sign-in", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "personal",
    });
    const reference = new URL(started.authorizationUrl).searchParams.get("state")!;
    expect((await putApp(workspace, { ...appBody(), expectedVersion: 1 })).status).toBe(200);
    const fixture = tokenFixture();
    const settled = await callback(fixture, reference);
    expect(new URL(settled.headers.get("location")!).searchParams.get("reason")).toBe(
      "client_unavailable",
    );
    expect(fixture.requests).toHaveLength(0);
  });

  test("a reconnect must sign in as the same account", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const first = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "personal",
    });
    const fixture = tokenFixture();
    await callback(fixture, new URL(first.authorizationUrl).searchParams.get("state")!);
    const [connection] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);
    const again = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      connectionId: connection!.id,
    });
    expect(again.response.status).toBe(200);
    fixture.setIdTokenClaims({
      iss: "https://login.microsoftonline.com/tenant-1/v2.0",
      tid: "tenant-1",
      oid: "someone-else",
    });
    const settled = await callback(
      fixture,
      new URL(again.authorizationUrl).searchParams.get("state")!,
    );
    expect(new URL(settled.headers.get("location")!).searchParams.get("reason")).toBe(
      "account_mismatch",
    );
  });
});
