import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import { environmentsEncryptionKeyBytes, type Settings } from "@opengeni/config";
import {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  signDelegatedAccessToken,
  type Permission,
} from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  buildConnectionTokenResolver,
  createDb,
  CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT,
  deleteWorkspace,
  encryptEnvironmentValue,
  listConnectionsMetadata,
  loadConnectionCredentialForBroker,
  recordConnectionDiagnostic,
  recordConnectionTokenRefresh,
  recordConnectionUsed,
  refreshOAuthConnectionCredential,
  setConnectionStatus,
  type ConnectionBrokerDeps,
  type ConnectionOAuthClient,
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
// Connection bound to the app that refreshes with the app's current client.

const DELEGATION_SECRET = "custom-api-oauth-delegation";
const STATE_SECRET = "custom-api-oauth-state";
const EDGE_ACCESS_KEY = "custom-api-oauth-edge";
const CLIENT_SECRET = "custom-api-client-secret-value";
const ROTATED_SECRET = "custom-api-rotated-secret-value";
/** The scopes a custom API's document declares: its install's execution reference names these. */
const DECLARED_SCOPES = ["api://example-api/access_as_user"];
// Loopback literals: the test environment allows them and needs no DNS.
const AUTHORIZE_URL = "http://127.0.0.1:9/oauth2/v2.0/authorize";
const TOKEN_URL = "http://127.0.0.1:9/oauth2/v2.0/token";
/** A replacement token endpoint an administrator may switch the app to. */
const OTHER_TOKEN_URL = "http://127.0.0.1:9/oauth2/v3/token";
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
  let issueRefreshToken = true;
  let scope: string | null = "api://example-api/access_as_user";
  let beforeResponse: (() => Promise<void>) | null = null;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url !== TOKEN_URL && url !== OTHER_TOKEN_URL) {
      return new Response("not found", { status: 404 });
    }
    const body = new URLSearchParams(String(init?.body ?? ""));
    requests.push({ url, body, authorization: new Headers(init?.headers).get("authorization") });
    await beforeResponse?.();
    const idToken = idTokenClaims
      ? `e30.${Buffer.from(JSON.stringify(idTokenClaims)).toString("base64url")}.sig`
      : undefined;
    return Response.json({
      access_token: `access-${requests.length}`,
      ...(issueRefreshToken ? { refresh_token: `refresh-${requests.length}` } : {}),
      token_type: "Bearer",
      expires_in: 3600,
      ...(scope === null ? {} : { scope }),
      ...(idToken ? { id_token: idToken } : {}),
    });
  };
  return {
    fetch,
    requests,
    setIdTokenClaims(value: Record<string, unknown> | null) {
      idTokenClaims = value;
    },
    /** Whether token responses carry a refresh token. */
    setIssueRefreshToken(value: boolean) {
      issueRefreshToken = value;
    },
    /** The `scope` token responses report; null omits it. */
    setScope(value: string | null) {
      scope = value;
    },
    /** Runs while the token request is in flight, before the server answers. */
    setBeforeResponse(value: (() => Promise<void>) | null) {
      beforeResponse = value;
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

/** Resolve the Connection as a custom API install's tools do, refreshing first. */
async function resolveForTools(
  workspace: Workspace,
  fixture: ReturnType<typeof tokenFixture>,
  connectionId: string,
  subjectScope: "subject" | "workspace",
) {
  return await buildConnectionTokenResolver(client.db, settings, undefined, {
    refreshTransport: { fetchImpl: fixture.fetch as never },
  })({
    workspaceId: workspace.workspaceId,
    ...(subjectScope === "subject" ? { subjectId: workspace.subjectId } : {}),
    serverId: "custom-api",
    destinationUrl: `https://${PROVIDER_DOMAIN}/v1/items`,
    forceRefresh: true,
    connectionRef: {
      connectionId,
      providerDomain: PROVIDER_DOMAIN,
      kind: "oauth2",
      scopes: [...DECLARED_SCOPES],
      subjectScope,
    },
  });
}

async function deleteApp(workspace: Workspace, version: number) {
  return await testApp().request(
    `/v1/workspaces/${workspace.workspaceId}/integrations/custom-oauth-apps/${PROVIDER_DOMAIN}?expectedVersion=${version}`,
    { method: "DELETE", headers: await headers(workspace, ADMIN) },
  );
}

/**
 * A confidential client's token endpoint: a request without the app's secret
 * gets invalid_client (RFC 6749 section 5.2), as Microsoft Entra ID answers.
 */
function confidentialTokenFixture() {
  const granted = tokenFixture();
  const requests: TokenRequest[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    const body = new URLSearchParams(String(init?.body ?? ""));
    const authorization = new Headers(init?.headers).get("authorization");
    requests.push({ url, body, authorization });
    if (!body.get("client_secret") && !authorization) {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }
    return await granted.fetch(input, init);
  };
  return { fetch, requests };
}

/**
 * How the release before custom API sign-in reads a stored binding: its
 * parseConnectionOAuthClient knew only `operator` and `connection` and read
 * any other source as no binding. #9111 changed the refresh request itself,
 * but what these tests rely on is unchanged since that release: the fallback
 * to the connection's own client, the refusal of an endpoint that is missing
 * or not a URL before any request, and that this refusal leaves the
 * Connection's status alone. The tests assert only that nothing is sent and
 * the Connection stays active.
 */
function previousReleaseOAuthClient(
  binding: ConnectionOAuthClient | null | undefined,
): ConnectionOAuthClient | null {
  return binding?.source === "operator" || binding?.source === "connection" ? binding : null;
}

/** resolveForTools, as the release before custom API sign-in runs it. */
async function resolveAsPreviousRelease(
  workspace: Workspace,
  fixture: { fetch: typeof globalThis.fetch },
  connectionId: string,
) {
  const deps: ConnectionBrokerDeps = {
    loadCredential: async (db, loadSettings, input) => {
      const loaded = await loadConnectionCredentialForBroker(db, loadSettings, input);
      return loaded && { ...loaded, oauthClient: previousReleaseOAuthClient(loaded.oauthClient) };
    },
    recordRefresh: recordConnectionTokenRefresh,
    setStatus: setConnectionStatus,
    recordUsed: recordConnectionUsed,
    recordDiagnostic: recordConnectionDiagnostic,
    refresh: refreshOAuthConnectionCredential,
    encrypt: encryptEnvironmentValue,
    keyBytes: environmentsEncryptionKeyBytes,
    now: () => new Date(),
  };
  return await buildConnectionTokenResolver(client.db, settings, deps, {
    refreshTransport: { fetchImpl: fixture.fetch as never },
  })({
    workspaceId: workspace.workspaceId,
    subjectId: workspace.subjectId,
    serverId: "custom-api",
    destinationUrl: `https://${PROVIDER_DOMAIN}/v1/items`,
    forceRefresh: true,
    connectionRef: {
      connectionId,
      providerDomain: PROVIDER_DOMAIN,
      kind: "oauth2",
      scopes: [...DECLARED_SCOPES],
      subjectScope: "subject",
    },
  });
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

  test("a version read before a removal never matches the app set up again", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody())).status).toBe(201);
    // One administrator still has version 1 open; another removes the app and
    // sets it up again.
    expect((await deleteApp(workspace, 1)).status).toBe(204);
    const recreated = await putApp(workspace, appBody({ clientId: "replacement-client" }));
    expect(recreated.status).toBe(201);
    const replacement = (await recreated.json()) as { version: number };
    expect(replacement.version).toBeGreaterThan(1);
    // The stale Remove and the stale edit are conflicts, not changes to the replacement.
    expect((await deleteApp(workspace, 1)).status).toBe(409);
    expect((await putApp(workspace, { ...appBody(), expectedVersion: 1 })).status).toBe(409);
    const listed = await testApp().request(
      `/v1/workspaces/${workspace.workspaceId}/integrations/custom-oauth-apps`,
      { headers: await headers(workspace, MEMBER) },
    );
    expect((await listed.json()).apps).toMatchObject([
      { clientId: "replacement-client", version: replacement.version },
    ]);
    // A removed app keeps no secret.
    expect((await deleteApp(workspace, replacement.version)).status).toBe(204);
    const [row] = await shared!.admin<{ client_secret_encrypted: string | null }[]>`
      select client_secret_encrypted from custom_api_oauth_apps
      where workspace_id = ${workspace.workspaceId}`;
    expect(row!.client_secret_encrypted).toBeNull();
    expect(
      (
        await (
          await testApp().request(
            `/v1/workspaces/${workspace.workspaceId}/integrations/custom-oauth-apps`,
            { headers: await headers(workspace, MEMBER) },
          )
        ).json()
      ).apps,
    ).toEqual([]);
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

    // The Connection is bound to the app and keeps no copy of its secret.
    const loaded = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: workspace.workspaceId,
      connectionId: connection.id,
      providerDomain: PROVIDER_DOMAIN,
      kind: "oauth2",
      subjectId: workspace.subjectId,
      allowSubjectOwned: true,
    });
    expect(loaded?.oauthClient).toEqual({
      source: "custom_api_app",
      providerDomain: PROVIDER_DOMAIN,
      appGeneration: expect.any(String),
      clientId: "example-client-id",
      tokenEndpoint: TOKEN_URL,
    });
    expect(loaded!.credential).not.toHaveProperty("client_secret");

    // An administrator rotates the secret. The next refresh, run as the
    // install's tools run it, sends the app's current secret and asks again
    // for exactly the scopes the server granted at sign-in.
    const { clientSecret: _old, ...sameClient } = appBody();
    expect(
      (await putApp(workspace, { ...sameClient, clientSecret: ROTATED_SECRET, expectedVersion: 1 }))
        .status,
    ).toBe(200);
    const refreshes = tokenFixture();
    expect(await resolveForTools(workspace, refreshes, connection.id, "subject")).toMatchObject({
      status: "ok",
    });
    expect(refreshes.requests).toHaveLength(1);
    const refresh = refreshes.requests[0]!.body;
    expect(refresh.get("grant_type")).toBe("refresh_token");
    expect(refresh.get("refresh_token")).toBe("refresh-1");
    expect(refresh.get("client_id")).toBe("example-client-id");
    expect(refresh.get("client_secret")).toBe(ROTATED_SECRET);
    expect(refresh.get("scope")).toBe("api://example-api/access_as_user");
    expect(refresh.has("resource")).toBe(false);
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
    const refreshes = tokenFixture();
    expect(await resolveForTools(workspace, refreshes, connection!.id, "workspace")).toMatchObject({
      status: "ok",
    });
    expect(refreshes.requests[0]!.body.get("resource")).toBe("https://api.example-resource.test/");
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

  test("a reconnect keeps an earlier refresh token only for the same client and account", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const signedIn = async (proveAccount: boolean) => {
      const workspace = await freshWorkspace();
      expect((await putApp(workspace, appBody())).status).toBe(201);
      const fixture = tokenFixture();
      if (!proveAccount) fixture.setIdTokenClaims(null);
      const first = await start(workspace, {
        providerDomain: PROVIDER_DOMAIN,
        ownership: "personal",
      });
      await callback(fixture, new URL(first.authorizationUrl).searchParams.get("state")!);
      const [connection] = (
        await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
      ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);
      const storedRefreshToken = async () =>
        (
          await loadConnectionCredentialForBroker(client.db, settings, {
            workspaceId: workspace.workspaceId,
            connectionId: connection!.id,
            providerDomain: PROVIDER_DOMAIN,
            kind: "oauth2",
            subjectId: workspace.subjectId,
            allowSubjectOwned: true,
          })
        )?.credential.refresh_token;
      const reconnect = async () => {
        const again = await start(workspace, {
          providerDomain: PROVIDER_DOMAIN,
          connectionId: connection!.id,
        });
        expect(again.response.status).toBe(200);
        const settled = await callback(
          fixture,
          new URL(again.authorizationUrl).searchParams.get("state")!,
        );
        const location = new URL(settled.headers.get("location")!);
        expect(location.searchParams.get("custom_api_oauth")).toBe("success");
        return location.searchParams.get("renewal");
      };
      expect(await storedRefreshToken()).toBe("refresh-1");
      return { workspace, fixture, storedRefreshToken, reconnect };
    };

    // The provider omits a new refresh token on a repeated sign-in to the same
    // client as the same account: the earlier one stays.
    const proven = await signedIn(true);
    proven.fixture.setIssueRefreshToken(false);
    expect(await proven.reconnect()).toBeNull();
    expect(await proven.storedRefreshToken()).toBe("refresh-1");

    // An administrator adds a scope to the same client, and the same account
    // signs in again with it. The earlier refresh token was granted without
    // it and cannot renew it, so the reconnect drops it and says so.
    const expanded = await signedIn(true);
    const { clientSecret: _secret, ...unchangedClient } = appBody();
    expect(
      (
        await putApp(expanded.workspace, {
          ...unchangedClient,
          scopes: [...unchangedClient.scopes, "write"],
          expectedVersion: 1,
        })
      ).status,
    ).toBe(200);
    expanded.fixture.setIssueRefreshToken(false);
    expanded.fixture.setScope("api://example-api/access_as_user write");
    expect(await expanded.reconnect()).toBe("unavailable");
    expect(await expanded.storedRefreshToken()).toBeUndefined();

    // An administrator starts sending a resource indicator, with the same
    // client and scopes. The earlier refresh token was granted without it
    // and may not renew it (RFC 8707 section 2.2), so the reconnect drops it.
    const retargeted = await signedIn(true);
    expect(
      (
        await putApp(retargeted.workspace, {
          ...unchangedClient,
          sendResourceParameter: true,
          resource: "https://api.example-resource.test",
          expectedVersion: 1,
        })
      ).status,
    ).toBe(200);
    retargeted.fixture.setIssueRefreshToken(false);
    expect(await retargeted.reconnect()).toBe("unavailable");
    expect(await retargeted.storedRefreshToken()).toBeUndefined();

    // An administrator moves the app to another token endpoint. The earlier
    // refresh token belongs to the old one, so the reconnect drops it.
    const { clientSecret: _kept, ...sameClient } = appBody();
    expect(
      (
        await putApp(proven.workspace, {
          ...sameClient,
          tokenUrl: OTHER_TOKEN_URL,
          expectedVersion: 1,
        })
      ).status,
    ).toBe(200);
    await proven.reconnect();
    expect(proven.fixture.requests.at(-1)!.url).toBe(OTHER_TOKEN_URL);
    expect(await proven.storedRefreshToken()).toBeUndefined();

    // A sign-in whose account the server never proved (no ID token) cannot
    // show that a reconnect is the same account: the earlier token is dropped.
    const unproven = await signedIn(false);
    unproven.fixture.setIssueRefreshToken(false);
    await unproven.reconnect();
    expect(await unproven.storedRefreshToken()).toBeUndefined();
  });

  test("signing in again to an account already connected continues on that Connection", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const fixture = tokenFixture();
    const signIn = async () => {
      const started = await start(workspace, {
        providerDomain: PROVIDER_DOMAIN,
        ownership: "personal",
      });
      const settled = await callback(
        fixture,
        new URL(started.authorizationUrl).searchParams.get("state")!,
      );
      return new URL(settled.headers.get("location")!).searchParams;
    };
    const first = await signIn();
    expect(first.get("custom_api_oauth")).toBe("success");
    // The provider grants a refresh token only on the first consent. A new
    // sign-in (not a reconnect) to the same account reuses the Connection
    // and its refresh token instead of adding one that cannot renew.
    fixture.setIssueRefreshToken(false);
    const second = await signIn();
    expect(second.get("custom_api_oauth")).toBe("success");
    expect(second.get("connectionId")).toBe(first.get("connectionId"));
    expect(second.get("renewal")).toBeNull();
    const connections = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN && item.status !== "revoked");
    expect(connections.map((item) => item.id)).toEqual([first.get("connectionId")!]);
    const stored = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: workspace.workspaceId,
      connectionId: first.get("connectionId")!,
      providerDomain: PROVIDER_DOMAIN,
      kind: "oauth2",
      subjectId: workspace.subjectId,
      allowSubjectOwned: true,
    });
    expect(stored?.credential.refresh_token).toBe("refresh-1");

    // A new sign-in to the same account that grants less leaves the
    // Connection, which an install may depend on, untouched.
    const [before] = connections;
    fixture.setScope("openid");
    const narrower = await signIn();
    expect(narrower.get("custom_api_oauth")).toBe("error");
    expect(narrower.get("reason")).toBe("narrower_grant");
    const [after] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN && item.status !== "revoked");
    expect(after!.version).toBe(before!.version);
    expect(after!.grantedScopes).toEqual(["api://example-api/access_as_user"]);
    fixture.setScope("api://example-api/access_as_user");

    // An administrator adds a scope. A new sign-in grants it but no refresh
    // token, and the earlier token was never granted the added scope: the
    // Connection would lose its renewal, so it stays untouched.
    const { clientSecret: _secret, ...unchangedClient } = appBody();
    expect(
      (
        await putApp(workspace, {
          ...unchangedClient,
          scopes: [...unchangedClient.scopes, "write"],
          expectedVersion: 1,
        })
      ).status,
    ).toBe(200);
    fixture.setScope("api://example-api/access_as_user write");
    const unrenewable = await signIn();
    expect(unrenewable.get("custom_api_oauth")).toBe("error");
    expect(unrenewable.get("reason")).toBe("renewal_not_granted");
    const [kept] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN && item.status !== "revoked");
    expect(kept!.version).toBe(before!.version);
    expect(
      (
        await loadConnectionCredentialForBroker(client.db, settings, {
          workspaceId: workspace.workspaceId,
          connectionId: kept!.id,
          providerDomain: PROVIDER_DOMAIN,
          kind: "oauth2",
          subjectId: workspace.subjectId,
          allowSubjectOwned: true,
        })
      )?.credential.refresh_token,
    ).toBe("refresh-1");
    // With fresh offline consent the same sign-in continues on it.
    fixture.setIssueRefreshToken(true);
    const renewed = await signIn();
    expect(renewed.get("connectionId")).toBe(first.get("connectionId"));
    expect(renewed.get("renewal")).toBeNull();
    fixture.setScope("api://example-api/access_as_user");

    // The provider refuses the Connection's refresh token (`invalid_grant`),
    // and the broker stops it. A new sign-in that brings no refresh token
    // never carries that refused token over: it is saved without one, and
    // the result says so.
    const refused = {
      fetch: (async () =>
        Response.json({ error: "invalid_grant" }, { status: 400 })) as typeof globalThis.fetch,
    } as ReturnType<typeof tokenFixture>;
    expect(
      (await resolveForTools(workspace, refused, first.get("connectionId")!, "subject")).status,
    ).not.toBe("ok");
    const [stopped] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.id === first.get("connectionId"));
    expect(stopped!.status).toBe("needs_reauth");
    fixture.setIssueRefreshToken(false);
    fixture.setScope("api://example-api/access_as_user write");
    const afterRefusal = await signIn();
    expect(afterRefusal.get("custom_api_oauth")).toBe("success");
    expect(afterRefusal.get("connectionId")).toBe(first.get("connectionId"));
    expect(afterRefusal.get("renewal")).toBe("unavailable");
    expect(
      (
        await loadConnectionCredentialForBroker(client.db, settings, {
          workspaceId: workspace.workspaceId,
          connectionId: first.get("connectionId")!,
          providerDomain: PROVIDER_DOMAIN,
          kind: "oauth2",
          subjectId: workspace.subjectId,
          allowSubjectOwned: true,
        })
      )?.credential.refresh_token,
    ).toBeUndefined();
    fixture.setIssueRefreshToken(true);
    fixture.setScope("api://example-api/access_as_user");

    // Another account is another Connection.
    fixture.setIssueRefreshToken(true);
    fixture.setIdTokenClaims({
      iss: "https://login.microsoftonline.com/tenant-1/v2.0",
      tid: "tenant-1",
      oid: "someone-else",
    });
    const other = await signIn();
    expect(other.get("custom_api_oauth")).toBe("success");
    expect(other.get("connectionId")).not.toBe(first.get("connectionId"));
  });

  test("an app removed and set up again never refreshes an earlier sign-in", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "personal",
    });
    await callback(tokenFixture(), new URL(started.authorizationUrl).searchParams.get("state")!);
    const [connection] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);
    expect((await deleteApp(workspace, 1)).status).toBe(204);
    // The very same client and token endpoint, before the member's next refresh.
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const refreshes = tokenFixture();
    const resolved = await resolveForTools(workspace, refreshes, connection!.id, "subject");
    expect(resolved.status).not.toBe("ok");
    expect(refreshes.requests).toHaveLength(0);
    const [after] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.id === connection!.id);
    expect(after!.status).toBe("needs_reauth");

    // Signing in again with the app set up again works and refreshes.
    const again = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      connectionId: after!.id,
    });
    const fixture = tokenFixture();
    await callback(fixture, new URL(again.authorizationUrl).searchParams.get("state")!);
    expect(
      (await resolveForTools(workspace, tokenFixture(), connection!.id, "subject")).status,
    ).toBe("ok");
  });

  test("an app removed or changed while the token request is in flight voids the sign-in", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    for (const change of ["remove", "edit"] as const) {
      const workspace = await freshWorkspace();
      expect((await putApp(workspace, appBody())).status).toBe(201);
      const started = await start(workspace, {
        providerDomain: PROVIDER_DOMAIN,
        ownership: "personal",
      });
      const fixture = tokenFixture();
      fixture.setBeforeResponse(async () => {
        const { clientSecret: _kept, ...sameClient } = appBody();
        const response =
          change === "remove"
            ? await deleteApp(workspace, 1)
            : await putApp(workspace, { ...sameClient, scopes: ["other"], expectedVersion: 1 });
        expect(response.status).toBeLessThan(300);
      });
      const settled = await callback(
        fixture,
        new URL(started.authorizationUrl).searchParams.get("state")!,
      );
      expect(fixture.requests).toHaveLength(1);
      expect(new URL(settled.headers.get("location")!).searchParams.get("reason")).toBe(
        "client_unavailable",
      );
      const connections = await listConnectionsMetadata(
        client.db,
        workspace.workspaceId,
        workspace.subjectId,
      );
      expect(connections.filter((item) => item.providerDomain === PROVIDER_DOMAIN)).toEqual([]);
    }
  });

  test("refresh asks again for the scopes the server granted, or the requested ones when it did not say", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    for (const [reported, expected] of [
      ["api://example-api/read", "api://example-api/read"],
      [null, "api://example-api/read api://example-api/write offline_access"],
    ] as const) {
      const workspace = await freshWorkspace();
      expect(
        (
          await putApp(
            workspace,
            appBody({
              scopes: ["api://example-api/read", "api://example-api/write", "offline_access"],
            }),
          )
        ).status,
      ).toBe(201);
      const started = await start(workspace, {
        providerDomain: PROVIDER_DOMAIN,
        ownership: "personal",
      });
      const fixture = tokenFixture();
      fixture.setScope(reported);
      await callback(fixture, new URL(started.authorizationUrl).searchParams.get("state")!);
      const [connection] = (
        await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
      ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);
      expect(connection!.grantedScopes).toEqual(expected.split(" "));
      const refreshes = tokenFixture();
      expect((await resolveForTools(workspace, refreshes, connection!.id, "subject")).status).toBe(
        "ok",
      );
      expect(refreshes.requests[0]!.body.get("scope")).toBe(expected);
    }
  });

  test("a scope name with a comma stays one scope through sign-in and refresh", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    // RFC 6749 section 3.3 separates scopes with spaces; a comma is part of a name.
    const scopes = [...DECLARED_SCOPES, "api://example-api/read,write", "offline_access"];
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody({ scopes }))).status).toBe(201);
    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "personal",
    });
    const fixture = tokenFixture();
    fixture.setScope(scopes.join(" "));
    await callback(fixture, new URL(started.authorizationUrl).searchParams.get("state")!);
    const [connection] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);
    expect(connection!.grantedScopes).toEqual(scopes);
    const refreshes = tokenFixture();
    refreshes.setScope(scopes.join(" "));
    expect((await resolveForTools(workspace, refreshes, connection!.id, "subject")).status).toBe(
      "ok",
    );
    expect(refreshes.requests[0]!.body.get("scope")).toBe(scopes.join(" "));
    const [after] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.id === connection!.id);
    expect(after!.grantedScopes).toEqual(scopes);
  });

  test("removing the app stops every refresh; the member signs in again", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "personal",
    });
    await callback(tokenFixture(), new URL(started.authorizationUrl).searchParams.get("state")!);
    const [connection] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);
    expect((await deleteApp(workspace, 1)).status).toBe(204);
    const refreshes = tokenFixture();
    const resolved = await resolveForTools(workspace, refreshes, connection!.id, "subject");
    expect(resolved.status).not.toBe("ok");
    // No secret, and no request, reaches the token endpoint.
    expect(refreshes.requests).toHaveLength(0);
    const [after] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.id === connection!.id);
    expect(after!.status).toBe("needs_reauth");
  });

  test("a release from before custom API sign-in never refreshes one, and leaves it active", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "personal",
    });
    await callback(tokenFixture(), new URL(started.authorizationUrl).searchParams.get("state")!);
    const [connection] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);

    // A rollback, an older worker during a rolling deploy, or a self-hosted
    // API updated before its worker: the older release finds nothing to
    // refresh with, sends nothing (above all not the refresh token without
    // the app's secret, which the server refuses with invalid_client) and
    // keeps the Connection active.
    const server = confidentialTokenFixture();
    expect((await resolveAsPreviousRelease(workspace, server, connection!.id)).status).not.toBe(
      "ok",
    );
    expect(server.requests).toHaveLength(0);
    const [afterOlder] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.id === connection!.id);
    expect(afterOlder!.status).toBe("active");
    // Because only the binding names the token endpoint: the credential's
    // token_endpoint, which such a release reads first, is not a URL.
    const stored = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: workspace.workspaceId,
      connectionId: connection!.id,
      providerDomain: PROVIDER_DOMAIN,
      kind: "oauth2",
      subjectId: workspace.subjectId,
      allowSubjectOwned: true,
    });
    expect(stored!.credential.token_endpoint).toBe(CUSTOM_API_APP_CREDENTIAL_TOKEN_ENDPOINT);
    expect(stored!.metadata).not.toHaveProperty("tokenEndpoint");
    expect(stored!.metadata).not.toHaveProperty("token_endpoint");
    expect(stored!.oauthClient).toMatchObject({
      source: "custom_api_app",
      tokenEndpoint: TOKEN_URL,
    });

    // Rolled forward, the same Connection refreshes with the app's secret.
    expect(await resolveForTools(workspace, server, connection!.id, "subject")).toMatchObject({
      status: "ok",
    });
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.url).toBe(TOKEN_URL);
    expect(server.requests[0]!.body.get("client_secret")).toBe(CLIENT_SECRET);
  });

  test("a token endpoint written into metadata never receives the refresh token", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const signIn = async () => {
      const started = await start(workspace, {
        providerDomain: PROVIDER_DOMAIN,
        ownership: "personal",
      });
      await callback(tokenFixture(), new URL(started.authorizationUrl).searchParams.get("state")!);
    };
    await signIn();
    const [connection] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);
    // A release from before custom API sign-in lets a member edit the
    // metadata of such a Connection, as of any other.
    // (A loopback address, so a request there reaches the recording fetch.)
    const poisoned = {
      tokenEndpoint: "http://127.0.0.1:9/attacker/token",
      token_endpoint: "http://127.0.0.1:9/attacker/token",
      clientId: "attacker-client",
      client_id: "attacker-client",
    };
    await shared!.admin`
      update connections set metadata = metadata || ${shared!.admin.json(poisoned)}::jsonb
      where id = ${connection!.id}::uuid`;
    // Records every token request, wherever it goes.
    const everyRequest = () => {
      const granted = tokenFixture();
      const requests: TokenRequest[] = [];
      const fetch: typeof globalThis.fetch = async (input, init) => {
        const url = input instanceof Request ? input.url : input.toString();
        const body = new URLSearchParams(String(init?.body ?? ""));
        requests.push({
          url,
          body,
          authorization: new Headers(init?.headers).get("authorization"),
        });
        return await granted.fetch(input, init);
      };
      return { fetch, requests };
    };

    // The previous release stops at the credential's own token endpoint.
    const older = everyRequest();
    expect((await resolveAsPreviousRelease(workspace, older, connection!.id)).status).not.toBe(
      "ok",
    );
    expect(older.requests).toHaveLength(0);
    // This release refreshes only at the app's token endpoint, as the app's client.
    const current = everyRequest();
    expect(
      await resolveForTools(workspace, current as never, connection!.id, "subject"),
    ).toMatchObject({ status: "ok" });
    expect(current.requests.map((request) => request.url)).toEqual([TOKEN_URL]);
    expect(current.requests[0]!.body.get("client_id")).toBe("example-client-id");
    expect(current.requests[0]!.body.get("client_secret")).toBe(CLIENT_SECRET);

    // A new sign-in keeps no client values from the metadata.
    await signIn();
    const stored = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: workspace.workspaceId,
      connectionId: connection!.id,
      providerDomain: PROVIDER_DOMAIN,
      kind: "oauth2",
      subjectId: workspace.subjectId,
      allowSubjectOwned: true,
    });
    for (const key of Object.keys(poisoned)) expect(stored!.metadata).not.toHaveProperty(key);
  });

  test("HTTP Basic client authentication form-encodes the client ID and secret", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    const clientId = "client:id+1";
    const secret = "s%cr+t /=:";
    expect(
      (
        await putApp(
          workspace,
          appBody({
            clientId,
            clientSecret: secret,
            tokenEndpointAuthMethod: "client_secret_basic",
          }),
        )
      ).status,
    ).toBe(201);
    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "workspace",
    });
    const fixture = tokenFixture();
    await callback(fixture, new URL(started.authorizationUrl).searchParams.get("state")!);
    const expected = `Basic ${Buffer.from("client%3Aid%2B1:s%25cr%2Bt+%2F%3D%3A").toString("base64")}`;
    expect(fixture.requests[0]!.authorization).toBe(expected);
    expect(fixture.requests[0]!.body.has("client_secret")).toBe(false);
    const [connection] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, null)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);
    const refreshes = tokenFixture();
    expect(await resolveForTools(workspace, refreshes, connection!.id, "workspace")).toMatchObject({
      status: "ok",
    });
    expect(refreshes.requests[0]!.authorization).toBe(expected);
  });

  test("only the sign-in writes a custom API sign-in Connection", async () => {
    if (!available) throw new Error("custom API sign-in tests require PostgreSQL");
    const workspace = await freshWorkspace();
    // A pasted credential cannot claim to be a sign-in, with a made-up account.
    const pasted = await testApp().request(`/v1/workspaces/${workspace.workspaceId}/connections`, {
      method: "POST",
      headers: await headers(workspace, MEMBER),
      body: JSON.stringify({
        providerDomain: PROVIDER_DOMAIN,
        kind: "oauth2",
        ownership: "personal",
        credential: { access_token: "pasted", token_type: "Bearer" },
        metadata: { credentialRole: "custom_api_oauth", providerPrincipalId: "tenant-1:victim" },
      }),
    });
    expect(pasted.status).toBe(422);

    // A shared sign-in's credential changes only through a new sign-in, which
    // keeps it on the same account.
    expect((await putApp(workspace, appBody())).status).toBe(201);
    const started = await start(workspace, {
      providerDomain: PROVIDER_DOMAIN,
      ownership: "workspace",
    });
    await callback(tokenFixture(), new URL(started.authorizationUrl).searchParams.get("state")!);
    const [connection] = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, null)
    ).filter((item) => item.providerDomain === PROVIDER_DOMAIN);
    const patched = await testApp().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection!.id}`,
      {
        method: "PATCH",
        headers: await headers(workspace, ADMIN),
        body: JSON.stringify({
          credential: { access_token: "someone-elses", token_type: "Bearer" },
          expectedVersion: connection!.version,
        }),
      },
    );
    expect(patched.status).toBe(422);
    const relabelled = await testApp().request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection!.id}`,
      {
        method: "PATCH",
        headers: await headers(workspace, ADMIN),
        body: JSON.stringify({ metadata: { credentialRole: "custom_api_oauth" } }),
      },
    );
    expect(relabelled.status).toBe(422);
  });
});
