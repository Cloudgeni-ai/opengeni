import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes, randomUUID } from "node:crypto";

import type { Settings } from "@opengeni/config";
import {
  OPENGENI_API_CONTRACT_HEADER,
  OPENGENI_API_CONTRACT_REVISION,
  type Permission,
  signDelegatedAccessToken,
} from "@opengeni/contracts";
import {
  PERSONAL_GITHUB_API_ORIGIN,
  PERSONAL_GITHUB_CREDENTIAL_ROLE,
  PERSONAL_GITHUB_TOKEN_URL,
  PERSONAL_GITHUB_USER_URL,
  PersonalGitHubConnectionMetadata,
} from "@opengeni/contracts/personal-github";
import {
  createDb,
  createOrganizationApiKey,
  ensureExternalIdentity,
  deleteWorkspace,
  ensureManagedAccessForUser,
  listConnectionsMetadata,
  loadConnectionCredentialForBroker,
  type DbClient,
} from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import { createSignedState, readSignedState } from "@opengeni/github";
import { resolveOAuthStateReference } from "../src/integrations/oauth-state-reference";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { answerPublicDns } from "@opengeni/testing/public-dns";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";

import { createApp } from "../src/app";

answerPublicDns("github.com");

const DELEGATION_SECRET = "personal-github-oauth-delegation";
const STATE_SECRET = "personal-github-oauth-state";
const EDGE_ACCESS_KEY = "personal-github-oauth-edge";
const CLIENT_ID = "personal-github-client";
const CLIENT_SECRET = "personal-github-secret";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;
let settings: Settings;
const workspaceIds: string[] = [];

beforeAll(async () => {
  const adminUrl = process.env.OPENGENI_PERSONAL_GITHUB_OAUTH_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_PERSONAL_GITHUB_OAUTH_TEST_POSTGRES_APP_URL;
  if ((adminUrl && !appUrl) || (!adminUrl && appUrl)) {
    throw new Error(
      "OPENGENI_PERSONAL_GITHUB_OAUTH_TEST_POSTGRES_ADMIN_URL and OPENGENI_PERSONAL_GITHUB_OAUTH_TEST_POSTGRES_APP_URL must be set together",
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
    shared = await acquireSharedTestDatabase("personal_github_oauth");
  }
  if (!shared) {
    available = false;
    console.warn("[personal-github-oauth] docker unavailable, skipping");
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
    githubPersonalOauthEnabled: true,
    githubPersonalOauthClientId: CLIENT_ID,
    githubPersonalOauthClientSecret: CLIENT_SECRET,
  });
}, 180_000);

afterAll(async () => {
  for (const workspaceId of workspaceIds) {
    await deleteWorkspace(client.db, workspaceId).catch(() => undefined);
  }
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function freshWorkspace() {
  const userId = `personal-github-${crypto.randomUUID()}`;
  const subjectId = `user:${userId}`;
  const access = await ensureManagedAccessForUser(client.db, {
    userId,
    email: `${userId}@example.test`,
    name: "Personal GitHub user",
  });
  const workspaceId = access.defaultWorkspaceId!;
  const personalWorkspaceId = access.workspaceGrants.find(
    (candidate) => candidate.workspaceId !== workspaceId,
  )!.workspaceId;
  const grant = access.workspaceGrants.find((candidate) => candidate.workspaceId === workspaceId)!;
  workspaceIds.push(...access.workspaceGrants.map((candidate) => candidate.workspaceId));
  return { accountId: grant.accountId, workspaceId, personalWorkspaceId, subjectId };
}

async function bearer(
  workspace: Awaited<ReturnType<typeof freshWorkspace>>,
  principalKind: "human_session" | "service" = "human_session",
  permissions: Permission[] = ["connections:read", "connections:write", "workspace:read"],
): Promise<string> {
  return `Bearer ${await signDelegatedAccessToken(DELEGATION_SECRET, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    subjectId: workspace.subjectId,
    permissions,
    principalKind,
    exp: Math.floor(Date.now() / 1_000) + 3_600,
  })}`;
}

function githubFixture() {
  const tokenRequests: URLSearchParams[] = [];
  const repositoryRequests: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
  const branchRequests: Array<{ url: string; redirect: RequestRedirect | undefined }> = [];
  let githubUserId = 123456;
  let scopes = "repo";
  let repositoryUnauthorizedOnce = false;
  let repositoryUnauthorizedAlways = false;
  // github.com answers a refused refresh with HTTP 200 and an OAuth error.
  let refreshError: string | null = null;
  const repository = {
    id: 987654321,
    full_name: "Cloudgeni-ai/opengeni",
    html_url: "https://attacker.example/not-trusted",
    default_branch: "main",
    visibility: "private",
    private: true,
    archived: false,
    disabled: false,
    permissions: { pull: true, push: true, admin: false, maintain: true, triage: true },
  };
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.href === PERSONAL_GITHUB_TOKEN_URL) {
      const body =
        init?.body instanceof URLSearchParams
          ? init.body
          : new URLSearchParams(typeof init?.body === "string" ? init.body : "");
      tokenRequests.push(body);
      if (refreshError && body.get("grant_type") === "refresh_token") {
        return Response.json({ error: refreshError });
      }
      return Response.json({
        access_token: `github-access-${tokenRequests.length}`,
        refresh_token: `github-refresh-${tokenRequests.length}`,
        token_type: "bearer",
        expires_in: 28_800,
        refresh_token_expires_in: 15_897_600,
        scope: scopes,
      });
    }
    if (url.href === PERSONAL_GITHUB_USER_URL) {
      return Response.json(
        { id: githubUserId, login: `octocat-${githubUserId}` },
        { headers: { "x-oauth-scopes": scopes } },
      );
    }
    if (url.origin === PERSONAL_GITHUB_API_ORIGIN && url.pathname === "/user/repos") {
      repositoryRequests.push({ url: url.toString(), redirect: init?.redirect });
      if (repositoryUnauthorizedAlways || repositoryUnauthorizedOnce) {
        repositoryUnauthorizedOnce = false;
        return Response.json({ message: "bad credentials" }, { status: 401 });
      }
      return Response.json([repository]);
    }
    if (
      url.origin === PERSONAL_GITHUB_API_ORIGIN &&
      url.pathname === "/repos/Cloudgeni-ai/opengeni"
    ) {
      repositoryRequests.push({ url: url.toString(), redirect: init?.redirect });
      return Response.json(repository);
    }
    if (
      url.origin === PERSONAL_GITHUB_API_ORIGIN &&
      url.pathname === "/repos/Cloudgeni-ai/opengeni/branches"
    ) {
      branchRequests.push({ url: url.toString(), redirect: init?.redirect });
      return Response.json([{ name: "feature/picker" }, { name: "main" }]);
    }
    return new Response("not found", { status: 404 });
  };
  return {
    fetch,
    tokenRequests,
    repositoryRequests,
    branchRequests,
    setGitHubUserId(value: number) {
      githubUserId = value;
    },
    setScopes(value: string) {
      scopes = value;
    },
    setRepositoryUnauthorizedOnce() {
      repositoryUnauthorizedOnce = true;
    },
    setRepositoryUnauthorizedAlways() {
      repositoryUnauthorizedAlways = true;
    },
    setRefreshError(code: string) {
      refreshError = code;
    },
  };
}

function testApp(fixture: ReturnType<typeof githubFixture>, overrides: Partial<Settings> = {}) {
  return createApp({
    settings: { ...settings, ...overrides },
    db: client.db,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: null,
    githubPersonalFetch: fixture.fetch,
  } as never);
}

async function start(
  fixture: ReturnType<typeof githubFixture>,
  workspace: Awaited<ReturnType<typeof freshWorkspace>>,
  connectionId?: string,
  principalKind: "human_session" | "service" = "human_session",
  options: { body?: Record<string, unknown>; settings?: Partial<Settings> } = {},
) {
  const path = connectionId
    ? `/v1/workspaces/${workspace.workspaceId}/connections/${connectionId}/github/reconnect`
    : `/v1/workspaces/${workspace.workspaceId}/connections/github/oauth/start`;
  const response = await testApp(fixture, options.settings).request(path, {
    method: "POST",
    headers: {
      authorization: await bearer(workspace, principalKind),
      "content-type": "application/json",
      "x-opengeni-access-key": EDGE_ACCESS_KEY,
      [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
    },
    body: JSON.stringify(options.body ?? {}),
  });
  const body = (await response.json()) as { authorizationUrl?: string; error?: unknown };
  return { response, authorizationUrl: body.authorizationUrl ?? "", body };
}

async function callback(
  fixture: ReturnType<typeof githubFixture>,
  state: string,
  options: { error?: string } = {},
) {
  const outcome = options.error
    ? `error=${encodeURIComponent(options.error)}`
    : "code=fixture-code";
  return await testApp(fixture).request(
    `/v1/integrations/github-personal/oauth/callback?${outcome}&state=${encodeURIComponent(state)}`,
  );
}

/** The full signed state a sign-in's short `state` reference stands for. */
async function fullStateOf(reference: string): Promise<string> {
  const full = await resolveOAuthStateReference(client.db, settings, reference);
  expect(full).not.toBe(reference);
  return full!;
}

describe("personal GitHub OAuth", () => {
  test("forces one credential refresh after a repository API 401", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const started = await start(fixture, workspace);
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    expect((await callback(fixture, state)).status).toBe(302);
    const [connection] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    fixture.setRepositoryUnauthorizedOnce();
    const response = await testApp(fixture).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection!.id}/github/repositories`,
      {
        headers: {
          authorization: await bearer(workspace),
          "x-opengeni-access-key": EDGE_ACCESS_KEY,
          [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
        },
      },
    );
    expect(response.status).toBe(200);
    expect(fixture.repositoryRequests).toHaveLength(2);
    expect(fixture.tokenRequests).toHaveLength(2);
    expect(fixture.tokenRequests[1]!.get("grant_type")).toBe("refresh_token");
  }, 60_000);

  test("a grant GitHub keeps refusing asks to reconnect GitHub, not to sign in again", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const started = await start(fixture, workspace);
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    expect((await callback(fixture, state)).status).toBe(302);
    const [connection] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    fixture.setRepositoryUnauthorizedAlways();
    const response = await testApp(fixture).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection!.id}/github/repositories`,
      {
        headers: {
          authorization: await bearer(workspace),
          "x-opengeni-access-key": EDGE_ACCESS_KEY,
          [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
        },
      },
    );
    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).toContain(
      "Reconnect your GitHub account to keep working as you",
    );
  }, 60_000);

  test("a refresh GitHub refuses moves the connection to reconnect", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const started = await start(fixture, workspace);
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    expect((await callback(fixture, state)).status).toBe(302);
    const [connection] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    fixture.setRepositoryUnauthorizedAlways();
    fixture.setRefreshError("bad_refresh_token");
    const response = await testApp(fixture).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection!.id}/github/repositories`,
      {
        headers: {
          authorization: await bearer(workspace),
          "x-opengeni-access-key": EDGE_ACCESS_KEY,
          [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
        },
      },
    );
    expect(response.status).toBe(409);
    expect(JSON.stringify(await response.json())).toContain(
      "Reconnect your GitHub account to keep working as you",
    );
    const [after] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(after!.status).toBe("needs_reauth");
  }, 60_000);

  test("a refresh GitHub cannot serve right now is try again, not reconnect", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const started = await start(fixture, workspace);
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    expect((await callback(fixture, state)).status).toBe(302);
    const [connection] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    fixture.setRepositoryUnauthorizedOnce();
    fixture.setRefreshError("temporarily_unavailable");
    const response = await testApp(fixture).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection!.id}/github/repositories`,
      {
        headers: {
          authorization: await bearer(workspace),
          "x-opengeni-access-key": EDGE_ACCESS_KEY,
          [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
        },
      },
    );
    expect(response.status).toBe(502);
    const [after] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(after!.status).toBe("active");
  }, 60_000);

  test("discovers and CAS-selects only serially verified owner repositories", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const started = await start(fixture, workspace);
    const state = new URL(started.authorizationUrl).searchParams.get("state")!;
    expect((await callback(fixture, state)).status).toBe(302);
    const [connection] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(connection).toBeDefined();
    const basePath = `/v1/workspaces/${workspace.workspaceId}/connections/${connection!.id}/github/repositories`;
    const headers = {
      authorization: await bearer(workspace),
      "content-type": "application/json",
      "x-opengeni-access-key": EDGE_ACCESS_KEY,
      [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
    };
    const app = testApp(fixture);

    const listed = await app.request(`${basePath}?limit=50`, { headers });
    expect(listed.status).toBe(200);
    const catalog = (await listed.json()) as {
      repositories: Array<{ repositoryId: string; canonicalUrl: string; selectedAccess: null }>;
      selection: {
        connectionAuthorityGeneration: number;
        selectionGeneration: number;
        repositories: unknown[];
      };
    };
    expect(catalog.repositories).toEqual([
      expect.objectContaining({
        repositoryId: "987654321",
        canonicalUrl: "https://github.com/Cloudgeni-ai/opengeni",
        selectedAccess: null,
      }),
    ]);
    expect(catalog.selection).toMatchObject({ selectionGeneration: 0, repositories: [] });
    expect(fixture.repositoryRequests[0]).toMatchObject({ redirect: "manual" });
    expect(new URL(fixture.repositoryRequests[0]!.url).searchParams.get("per_page")).toBe("50");
    const branchPath = `${basePath}/987654321/branches`;
    const unselectedBranches = await app.request(branchPath, { headers });
    expect(unselectedBranches.status).toBe(404);
    expect(fixture.branchRequests).toHaveLength(0);

    const replacementBody = JSON.stringify({
      expectedConnectionAuthorityGeneration: catalog.selection.connectionAuthorityGeneration,
      expectedSelectionGeneration: 0,
      idempotencyKey: "select-opengeni-1",
      repositories: [
        {
          repositoryId: "987654321",
          fullName: "Cloudgeni-ai/opengeni",
          access: "write",
        },
      ],
    });
    const selected = await app.request(basePath, {
      method: "PUT",
      headers,
      body: replacementBody,
    });
    expect(selected.status).toBe(200);
    const selection = (await selected.json()) as {
      selectionGeneration: number;
      repositories: Array<{ repositoryId: string; selectedAccess: string }>;
    };
    expect(selection).toMatchObject({
      selectionGeneration: 1,
      repositories: [{ repositoryId: "987654321", selectedAccess: "write" }],
    });

    // All my repositories waits for the deployment to allow it.
    const status = await app.request(`/v1/workspaces/${workspace.workspaceId}/connections/github`, {
      headers,
    });
    expect(
      ((await status.json()) as { allRepositoriesAvailable?: boolean }).allRepositoriesAvailable,
    ).toBe(false);
    const allRepositories = await app.request(basePath, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        expectedConnectionAuthorityGeneration: catalog.selection.connectionAuthorityGeneration,
        expectedSelectionGeneration: selection.selectionGeneration,
        idempotencyKey: "all-repositories-unavailable",
        repositories: [],
        allRepositoriesAccess: "write",
      }),
    });
    expect(allRepositories.status).toBe(409);

    const replay = await app.request(basePath, {
      method: "PUT",
      headers,
      body: replacementBody,
    });
    expect(replay.status).toBe(200);
    expect((await replay.json()) as { selectionGeneration: number }).toMatchObject({
      selectionGeneration: 1,
    });

    const branches = await app.request(`${branchPath}?cursor=2&limit=2`, { headers });
    expect(branches.status).toBe(200);
    expect(await branches.json()).toEqual({
      branches: [
        { name: "feature/picker", isDefault: false },
        { name: "main", isDefault: true },
      ],
      nextCursor: 3,
    });
    expect(fixture.branchRequests).toEqual([expect.objectContaining({ redirect: "manual" })]);
    const branchUrl = new URL(fixture.branchRequests[0]!.url);
    expect(branchUrl.searchParams.get("page")).toBe("2");
    expect(branchUrl.searchParams.get("per_page")).toBe("2");

    const verified = await app.request(`${basePath}/verify`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        expectedConnectionAuthorityGeneration: catalog.selection.connectionAuthorityGeneration,
        expectedSelectionGeneration: selection.selectionGeneration,
        idempotencyKey: "verify-opengeni-1",
      }),
    });
    expect(verified.status).toBe(200);
    expect((await verified.json()) as { selectionGeneration: number }).toMatchObject({
      selectionGeneration: 1,
    });
    expect(
      fixture.repositoryRequests.slice(1).map((request) => new URL(request.url).pathname),
    ).toEqual([
      "/repos/Cloudgeni-ai/opengeni",
      "/repos/Cloudgeni-ai/opengeni",
      "/repos/Cloudgeni-ai/opengeni",
    ]);

    const beforeDenied = fixture.repositoryRequests.length;
    const denied = await app.request(basePath, {
      headers: { ...headers, authorization: await bearer(workspace, "service") },
    });
    expect(denied.status).toBe(422);
    expect(fixture.repositoryRequests).toHaveLength(beforeDenied);
  }, 60_000);

  test("embedded GitHub uses external owning-user authority and an exact durable callback", async () => {
    if (!available) throw new Error("PostgreSQL required");
    const workspace = await freshWorkspace();
    const identity = await ensureExternalIdentity(client.db, {
      accountId: workspace.accountId,
      externalId: "github-product-user",
    });
    const token = randomBytes(24).toString("hex");
    await createOrganizationApiKey(client.db, {
      accountId: workspace.accountId,
      name: "GitHub embedding",
      prefix: "test",
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: ["workspace:read", "connections:read", "connections:write"],
    });
    const headers = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-opengeni-access-key": EDGE_ACCESS_KEY,
      [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
      "x-opengeni-external-actor": encodeURIComponent(
        JSON.stringify({ mode: "external", identity: { externalId: identity.externalId } }),
      ),
    };
    const github = githubFixture();
    const server = testApp(github);
    const base = `/v1/workspaces/${identity.personalWorkspaceId}/connect/attempts`;
    const returnUrl = "https://HOST.example:443/finish?x=%2f#GitHub";
    const begin = await server.request(base, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerId: "github-personal",
        ownership: "personal",
        returnUrl,
        idempotencyKey: randomUUID(),
      }),
    });
    expect(begin.status).toBe(200);
    const attempt = await begin.json();
    const authorization = new URL(attempt.nextAction.url);
    expect(authorization.searchParams.get("code_challenge_method")).toBe("S256");
    const invokeCallback = () =>
      server.request(
        `/v1/integrations/github-personal/oauth/callback?${new URLSearchParams({ code: "fixture-code", state: authorization.searchParams.get("state")! })}`,
      );
    expect((await invokeCallback()).headers.get("location")).toBe(returnUrl);
    expect(await (await server.request(`${base}/${attempt.id}`, { headers })).json()).toMatchObject(
      {
        state: "complete",
        completionRequirement: "connection",
        account: { ownership: "personal", providerId: "github-personal" },
      },
    );
    expect((await invokeCallback()).headers.get("location")).toBe(returnUrl);
    expect(github.tokenRequests).toHaveLength(1);
  });

  test("connects one verified user-owned account with PKCE and encrypted credentials", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const started = await start(fixture, workspace);
    expect(started.response.status).toBe(200);
    const authorizationUrl = new URL(started.authorizationUrl);
    expect(authorizationUrl.origin).toBe("https://github.com");
    expect(authorizationUrl.searchParams.get("scope")).toBe("repo workflow");
    expect(authorizationUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authorizationUrl.searchParams.get("redirect_uri")).toBe(
      "http://127.0.0.1:8000/v1/integrations/github-personal/oauth/callback",
    );
    const state = authorizationUrl.searchParams.get("state")!;
    const connected = await callback(fixture, state);
    expect(connected.status).toBe(302);
    const location = new URL(connected.headers.get("location")!);
    expect(location.searchParams.get("github_personal_oauth")).toBe("success");

    const connections = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(connections).toHaveLength(1);
    const connection = connections[0]!;
    expect(connection).toMatchObject({
      subjectId: workspace.subjectId,
      authorityId: expect.any(String),
      providerDomain: "github.com",
      kind: "oauth2",
      status: "active",
      grantedScopes: ["repo"],
      metadata: {
        credentialRole: PERSONAL_GITHUB_CREDENTIAL_ROLE,
        providerFamily: "github",
        providerPrincipalId: "123456",
        githubUserId: "123456",
        githubLogin: "octocat-123456",
      },
    });
    expect(JSON.stringify(connection)).not.toContain("github-access");
    expect(JSON.stringify(connection)).not.toContain(CLIENT_SECRET);
    const credential = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: workspace.workspaceId,
      connectionId: connection.id,
      providerDomain: "github.com",
      kind: "oauth2",
      subjectId: workspace.subjectId,
      allowSubjectOwned: true,
    });
    expect(credential?.credential).toMatchObject({
      access_token: "github-access-1",
      refresh_token: "github-refresh-1",
      client_id: CLIENT_ID,
    });
    expect(credential?.credential.client_secret).toBeUndefined();
    expect(fixture.tokenRequests[0]?.get("code_verifier")).toHaveLength(64);

    const replay = await callback(fixture, state);
    expect(new URL(replay.headers.get("location")!).searchParams.get("reason")).toBe(
      "state_replayed",
    );
    expect(fixture.tokenRequests).toHaveLength(1);

    const expiredState = createSignedState(
      STATE_SECRET,
      readSignedState(await fullStateOf(state), STATE_SECRET) as Record<string, unknown>,
      Math.floor(Date.now() / 1_000) - 601,
    );
    const expired = await callback(fixture, expiredState);
    expect(new URL(expired.headers.get("location")!).searchParams.get("reason")).toBe(
      "invalid_state",
    );
    expect(fixture.tokenRequests).toHaveLength(1);
  }, 60_000);

  test("the signed canonical managed-human claim reaches the personal-workspace authority lane", async () => {
    if (!available) return;
    const provisioned = await freshWorkspace();
    const workspace = { ...provisioned, workspaceId: provisioned.personalWorkspaceId };
    const fixture = githubFixture();
    const started = await start(fixture, workspace);
    expect(started.response.status).toBe(200);
    const originalState = new URL(started.authorizationUrl).searchParams.get("state")!;
    const decoded = readSignedState(await fullStateOf(originalState), STATE_SECRET) as Record<
      string,
      unknown
    >;
    const canonicalState = createSignedState(STATE_SECRET, {
      ...decoded,
      canonicalManagedHumanSession: true,
    });
    const connected = await callback(fixture, canonicalState);
    expect(
      new URL(connected.headers.get("location")!).searchParams.get("github_personal_oauth"),
    ).toBe("success");
    const [connection] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(connection?.authorityId).toEqual(expect.any(String));
    expect(connection?.subjectId).toBe(workspace.subjectId);
  }, 60_000);

  test("repeated and concurrent same-account starts preserve one stable credential binding", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const firstStart = await start(fixture, workspace);
    await callback(fixture, new URL(firstStart.authorizationUrl).searchParams.get("state")!);
    const [first] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    const firstMetadata = PersonalGitHubConnectionMetadata.parse(first!.metadata);

    const secondStart = await start(fixture, workspace);
    await callback(fixture, new URL(secondStart.authorizationUrl).searchParams.get("state")!);
    const concurrentStarts = await Promise.all([
      start(fixture, workspace),
      start(fixture, workspace),
    ]);
    const concurrentCallbacks = await Promise.all(
      concurrentStarts.map(
        async (candidate) =>
          await callback(fixture, new URL(candidate.authorizationUrl).searchParams.get("state")!),
      ),
    );
    expect(
      concurrentCallbacks.map((response) =>
        new URL(response.headers.get("location")!).searchParams.get("github_personal_oauth"),
      ),
    ).toEqual(["success", "success"]);

    const connections = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(connections).toHaveLength(1);
    const finalMetadata = PersonalGitHubConnectionMetadata.parse(connections[0]!.metadata);
    expect(finalMetadata.credentialBindingId).toBe(firstMetadata.credentialBindingId);
    expect(finalMetadata.connectedAt).toBe(firstMetadata.connectedAt);
  }, 60_000);

  test("concurrent first connects for different GitHub accounts admit exactly one principal", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const firstFixture = githubFixture();
    const secondFixture = githubFixture();
    secondFixture.setGitHubUserId(999999);
    const [firstStart, secondStart] = await Promise.all([
      start(firstFixture, workspace),
      start(secondFixture, workspace),
    ]);
    const callbacks = await Promise.all([
      callback(firstFixture, new URL(firstStart.authorizationUrl).searchParams.get("state")!),
      callback(secondFixture, new URL(secondStart.authorizationUrl).searchParams.get("state")!),
    ]);
    expect(
      callbacks
        .map((response) =>
          new URL(response.headers.get("location")!).searchParams.get("github_personal_oauth"),
        )
        .sort(),
    ).toEqual(["error", "success"]);
    const connections = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(connections).toHaveLength(1);
    expect(["123456", "999999"]).toContain(
      PersonalGitHubConnectionMetadata.parse(connections[0]!.metadata).providerPrincipalId,
    );
  }, 60_000);

  test("rejects machines, generic credential injection, insufficient scopes, and account switches", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    expect((await start(fixture, workspace, undefined, "service")).response.status).toBe(422);

    const generic = await testApp(fixture).request(
      `/v1/workspaces/${workspace.workspaceId}/connections`,
      {
        method: "POST",
        headers: {
          authorization: await bearer(workspace),
          "content-type": "application/json",
          "x-opengeni-access-key": EDGE_ACCESS_KEY,
          [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
        },
        body: JSON.stringify({
          providerDomain: "github.com",
          kind: "oauth2",
          ownership: "personal",
          credential: { access_token: "forged" },
          metadata: {},
        }),
      },
    );
    expect(generic.status).toBe(422);

    fixture.setScopes("read:user");
    const insufficient = await start(fixture, workspace);
    const denied = await callback(
      fixture,
      new URL(insufficient.authorizationUrl).searchParams.get("state")!,
    );
    expect(new URL(denied.headers.get("location")!).searchParams.get("reason")).toBe(
      "scope_not_granted",
    );
    fixture.setScopes("repo");

    const connectedStart = await start(fixture, workspace);
    await callback(fixture, new URL(connectedStart.authorizationUrl).searchParams.get("state")!);
    const connection = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    )[0]!;
    const reconnect = await start(fixture, workspace, connection.id);
    fixture.setGitHubUserId(999999);
    const switched = await callback(
      fixture,
      new URL(reconnect.authorizationUrl).searchParams.get("state")!,
    );
    expect(new URL(switched.headers.get("location")!).searchParams.get("reason")).toBe(
      "account_mismatch",
    );
    const unchanged = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    )[0]!;
    expect(unchanged.version).toBe(connection.version);
  }, 60_000);

  test("asks for the deployment's scopes and records every granted scope beside the repo authority", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    // A deployment that keeps repo only asks for repo only.
    const repoOnly = await start(fixture, workspace, undefined, "human_session", {
      settings: { githubPersonalOauthScopes: "repo" },
    });
    expect(new URL(repoOnly.authorizationUrl).searchParams.get("scope")).toBe("repo");

    // The default asks for repo and workflow; GitHub answers with both.
    fixture.setScopes("repo,workflow");
    const started = await start(fixture, workspace);
    expect(new URL(started.authorizationUrl).searchParams.get("scope")).toBe("repo workflow");
    const connected = await callback(
      fixture,
      new URL(started.authorizationUrl).searchParams.get("state")!,
    );
    expect(
      new URL(connected.headers.get("location")!).searchParams.get("github_personal_oauth"),
    ).toBe("success");
    const [connection] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    // The authority every check (and every older release) relies on stays repo.
    expect(connection!.grantedScopes).toEqual(["repo"]);
    expect(connection!.metadata.oauthScopes).toEqual(["repo", "workflow"]);
    const credential = await loadConnectionCredentialForBroker(client.db, settings, {
      workspaceId: workspace.workspaceId,
      connectionId: connection!.id,
      providerDomain: "github.com",
      kind: "oauth2",
      subjectId: workspace.subjectId,
      allowSubjectOwned: true,
    });
    expect(credential?.credential.scope).toBe("repo workflow");

    // The connection keeps working: repository discovery runs as the person.
    const listed = await testApp(fixture).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection!.id}/github/repositories`,
      {
        headers: {
          authorization: await bearer(workspace),
          "x-opengeni-access-key": EDGE_ACCESS_KEY,
          [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
        },
      },
    );
    expect(listed.status).toBe(200);

    // Anything broader than the allowlist is still refused.
    fixture.setScopes("repo,workflow,admin:org");
    const broader = await start(fixture, workspace, connection!.id);
    const refused = await callback(
      fixture,
      new URL(broader.authorizationUrl).searchParams.get("state")!,
    );
    expect(new URL(refused.headers.get("location")!).searchParams.get("reason")).toBe(
      "scope_not_granted",
    );
  }, 60_000);

  test("a repo-only connection gets workflow access with one plain reconnect, and keeps its grant if the person declines", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const first = await start(fixture, workspace, undefined, "human_session", {
      settings: { githubPersonalOauthScopes: "repo" },
    });
    await callback(fixture, new URL(first.authorizationUrl).searchParams.get("state")!);
    const [connection] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(connection!.metadata.oauthScopes).toEqual(["repo"]);

    // The person declines on GitHub: the existing connection is untouched.
    const declinedStart = await start(fixture, workspace, connection!.id);
    expect(new URL(declinedStart.authorizationUrl).searchParams.get("scope")).toBe("repo workflow");
    const declined = await callback(
      fixture,
      new URL(declinedStart.authorizationUrl).searchParams.get("state")!,
      { error: "access_denied" },
    );
    expect(
      new URL(declined.headers.get("location")!).searchParams.get("github_personal_oauth"),
    ).toBe("error");
    const [unchanged] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(unchanged!.version).toBe(connection!.version);
    expect(unchanged!.metadata.oauthScopes).toEqual(["repo"]);

    fixture.setScopes("repo,workflow");
    const again = await start(fixture, workspace, connection!.id);
    await callback(fixture, new URL(again.authorizationUrl).searchParams.get("state")!);
    const [upgraded] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(upgraded!.id).toBe(connection!.id);
    expect(upgraded!.status).toBe("active");
    expect(upgraded!.grantedScopes).toEqual(["repo"]);
    expect(upgraded!.metadata.oauthScopes).toEqual(["repo", "workflow"]);
    expect(upgraded!.metadata.credentialBindingId).toBe(connection!.metadata.credentialBindingId);
  }, 60_000);

  test("GitHub returns every scope ever granted: a repo-only deployment accepts and records workflow", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const repoOnly = { githubPersonalOauthScopes: "repo" };
    fixture.setScopes("repo,workflow");
    const started = await start(fixture, workspace, undefined, "human_session", {
      settings: repoOnly,
    });
    expect(new URL(started.authorizationUrl).searchParams.get("scope")).toBe("repo");
    const connected = await callback(
      fixture,
      new URL(started.authorizationUrl).searchParams.get("state")!,
    );
    expect(
      new URL(connected.headers.get("location")!).searchParams.get("github_personal_oauth"),
    ).toBe("success");
    const [connection] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(connection!.grantedScopes).toEqual(["repo"]);
    expect(connection!.metadata.oauthScopes).toEqual(["repo", "workflow"]);
  }, 60_000);

  test("the web reconnect runs through a connect attempt that ends complete, or failed with the reason", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const first = await start(fixture, workspace, undefined, "human_session", {
      settings: { githubPersonalOauthScopes: "repo" },
    });
    await callback(fixture, new URL(first.authorizationUrl).searchParams.get("state")!);
    const [connection] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    const headers = {
      authorization: await bearer(workspace),
      "content-type": "application/json",
      "x-opengeni-access-key": EDGE_ACCESS_KEY,
      [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
    };
    const server = testApp(fixture);
    const returnUrl = `http://127.0.0.1:3000/workspaces/${workspace.workspaceId}/plugins`;
    const attemptFor = async () => {
      const begin = await server.request(
        `/v1/workspaces/${workspace.workspaceId}/connect/attempts`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            providerId: "github-personal",
            ownership: "personal",
            returnUrl,
            idempotencyKey: randomUUID(),
            reconnectAccountId: connection!.id,
          }),
        },
      );
      expect(begin.status).toBe(200);
      const attempt = (await begin.json()) as { id: string; nextAction: { url: string } };
      expect(new URL(attempt.nextAction.url).searchParams.get("scope")).toBe("repo workflow");
      const finished = await callback(
        fixture,
        new URL(attempt.nextAction.url).searchParams.get("state")!,
      );
      expect(finished.headers.get("location")).toBe(returnUrl);
      const read = await server.request(
        `/v1/workspaces/${workspace.workspaceId}/connect/attempts/${attempt.id}`,
        { headers },
      );
      return (await read.json()) as { state: string; error?: { code: string } };
    };

    // GitHub grants less than Opengeni accepts: the attempt fails with the reason.
    fixture.setScopes("read:user");
    expect(await attemptFor()).toMatchObject({
      state: "failed",
      error: { code: "scope_not_granted" },
    });

    fixture.setScopes("repo,workflow");
    expect((await attemptFor()).state).toBe("complete");
    const [upgraded] = await listConnectionsMetadata(
      client.db,
      workspace.workspaceId,
      workspace.subjectId,
    );
    expect(upgraded!.id).toBe(connection!.id);
    expect(upgraded!.metadata.oauthScopes).toEqual(["repo", "workflow"]);
  }, 60_000);

  test("disconnect is generation-fenced and idempotent", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const fixture = githubFixture();
    const started = await start(fixture, workspace);
    await callback(fixture, new URL(started.authorizationUrl).searchParams.get("state")!);
    const connection = (
      await listConnectionsMetadata(client.db, workspace.workspaceId, workspace.subjectId)
    )[0]!;
    const body = {
      expectedVersion: connection.version,
      idempotencyKey: crypto.randomUUID(),
    };
    // One's own account: the narrow permission is enough to remove it.
    const authorization = await bearer(workspace, "human_session", [
      "workspace:read",
      "connections:personal",
    ]);
    const machineDisconnect = await testApp(fixture).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection.id}`,
      {
        method: "DELETE",
        headers: {
          authorization: await bearer(workspace, "service"),
          "content-type": "application/json",
          "x-opengeni-access-key": EDGE_ACCESS_KEY,
          [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
        },
        body: JSON.stringify(body),
      },
    );
    expect(machineDisconnect.status).toBe(422);
    const genericDisconnect = await testApp(fixture).request(
      `/v1/workspaces/${workspace.workspaceId}/connections/${connection.id}`,
      {
        method: "DELETE",
        headers: {
          authorization,
          "content-type": "application/json",
          "x-opengeni-access-key": EDGE_ACCESS_KEY,
          [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
        },
        body: "{}",
      },
    );
    expect(genericDisconnect.status).toBe(400);
    const disconnect = () =>
      testApp(fixture).request(
        `/v1/workspaces/${workspace.workspaceId}/connections/${connection.id}`,
        {
          method: "DELETE",
          headers: {
            authorization,
            "content-type": "application/json",
            "x-opengeni-access-key": EDGE_ACCESS_KEY,
            [OPENGENI_API_CONTRACT_HEADER]: OPENGENI_API_CONTRACT_REVISION,
          },
          body: JSON.stringify(body),
        },
      );
    const first = await disconnect();
    const second = await disconnect();
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(((await first.json()) as { connection: { status: string } }).connection.status).toBe(
      "revoked",
    );
    expect(((await second.json()) as { connection: { status: string } }).connection.status).toBe(
      "revoked",
    );
  }, 60_000);
});
