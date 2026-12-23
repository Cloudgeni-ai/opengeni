import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION } from "@opengeni/capabilities";
import {
  OPENGENI_DESKTOP_APP_HEADER,
  oauthSignInToFinishTarget,
  type AccessContext,
} from "@opengeni/contracts";
import {
  PERSONAL_GITHUB_TOKEN_URL,
  PERSONAL_GITHUB_USER_URL,
} from "@opengeni/contracts/personal-github";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  createDb,
  ensureManagedAccessForUserWithOrganizationMemberships,
  listConnectionsMetadata,
  type DbClient,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { startTestMcpServer } from "@opengeni/testing/mcp";
import { answerPublicDns } from "@opengeni/testing/public-dns";
import { testSettings } from "@opengeni/testing/settings";
import type { Hono } from "hono";

import { createApp } from "../src/app";
import {
  OAUTH_BROWSER_BINDING_COOKIE,
  OAUTH_BROWSER_BINDING_SECURE_COOKIE,
} from "../src/integrations/oauth-browser-binding";

answerPublicDns("graph.microsoft.com", "login.microsoftonline.com");

// CASA 3.2.2: an integration OAuth state is bound to the browser, or the
// signed-in person, that started it. These cases start from a real managed
// browser session, as the console does, and finish the consent either in that
// browser or in someone else's.

const STATE_SECRET = "oauth-browser-binding-state-secret";
const PUBLIC_BASE_URL = "https://app.example.test";

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

const authSessionBySessionCookie = new Map<
  string,
  { authSessionId: string; userId: string; email: string }
>();

const settings = testSettings({
  productAccessMode: "managed",
  delegationSecret: `oauth-browser-binding-${crypto.randomUUID()}`,
  sandboxBackend: "none",
  integrationsEnabled: true,
  integrationsStateSecret: STATE_SECRET,
  environmentsEncryptionKey: Buffer.alloc(32, 9).toString("base64"),
  publicBaseUrl: PUBLIC_BASE_URL,
  integrationsOauthClientsJson: JSON.stringify({
    "https://login.microsoftonline.com/common/v2.0": {
      clientId: "microsoft-binding-client",
      clientSecret: "microsoft-binding-secret",
      tokenEndpointAuthMethod: "client_secret_post",
    },
  }),
  githubPersonalOauthEnabled: true,
  githubPersonalOauthClientId: "personal-github-binding-client",
  githubPersonalOauthClientSecret: "personal-github-binding-secret",
});

function microsoftFixture() {
  const tokenRequests: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.href === MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION.authentication.tokenUrl) {
      tokenRequests.push(url.href);
      return Response.json({
        access_token: `microsoft-access-${tokenRequests.length}`,
        refresh_token: "microsoft-refresh-token",
        token_type: "Bearer",
        expires_in: 3600,
        scope: MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION.authentication.scopes.join(" "),
      });
    }
    if (url.origin === "https://graph.microsoft.com" && url.pathname === "/v1.0/me") {
      return Response.json({
        id: "microsoft-principal-binding",
        mail: "mailbox.owner@example.com",
        userPrincipalName: "mailbox.owner@example.com",
        displayName: "Mailbox Owner",
      });
    }
    return new Response("not found", { status: 404 });
  }) as typeof globalThis.fetch;
  return { fetch: fetchImpl, tokenRequests };
}

function buildApp(
  fetchImpl?: typeof globalThis.fetch,
  githubPersonalFetch?: typeof globalThis.fetch,
): Hono {
  const noop = async () => undefined;
  return createApp({
    settings,
    db: client!.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      startSession: noop,
      signalSessionMessage: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    githubStateSecret: "test",
    objectStorage: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
    managedAuth: {
      api: {
        getSession: async ({ headers }: { headers: Headers }) => {
          // The session cookie is the first one; a browser may hold others.
          const session = (headers.get("cookie") ?? "").split(";")[0]!.trim();
          const record = authSessionBySessionCookie.get(session);
          if (!record) return { headers: new Headers(), response: null };
          return {
            headers: new Headers(),
            response: {
              session: { id: record.authSessionId },
              user: { id: record.userId, email: record.email, name: "Managed human" },
            },
          };
        },
      },
    } as never,
    ...(fetchImpl
      ? { apiIntegrationOAuthFetch: fetchImpl, apiIntegrationSourceFetch: fetchImpl }
      : {}),
    ...(githubPersonalFetch ? { githubPersonalFetch } : {}),
  } as unknown as ApiRouteDeps);
}

type ManagedHuman = { subjectId: string; cookie: string; personalWorkspaceId: string };

async function provisionManagedHuman(): Promise<ManagedHuman> {
  if (!client || !shared) throw new Error("test database unavailable");
  const userId = `oauth-binding-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  const authSessionId = `session-${crypto.randomUUID()}`;
  const cookie = `session=${authSessionId}`;
  await shared.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, 'Managed human', ${email}, true)`;
  await shared.admin`
    insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  await ensureManagedAccessForUserWithOrganizationMemberships(client.db, {
    userId,
    email,
    name: "Managed human",
    emailVerified: true,
  });
  const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  await shared.admin`
    insert into auth_sessions (
      id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
    )`;
  authSessionBySessionCookie.set(cookie, { authSessionId, userId, email });
  const subjectId = `user:${userId}`;
  const response = await buildApp().request(`${PUBLIC_BASE_URL}/v1/access/me`, {
    headers: { cookie },
  });
  if (response.status !== 200) throw new Error(`managed provisioning failed: ${response.status}`);
  const access = (await response.json()) as AccessContext;
  const [membership] = await shared.admin<Array<{ personalWorkspaceId: string }>>`
    select personal_workspace_id as "personalWorkspaceId"
    from organization_memberships
    where account_id = ${access.defaultAccountId!} and subject_id = ${subjectId}
      and status = 'active'`;
  if (!membership) throw new Error("managed human has no active organization membership");
  return { subjectId, cookie, personalWorkspaceId: membership.personalWorkspaceId };
}

async function startOneDrive(
  app: Hono,
  human: ManagedHuman,
  extraHeaders: Record<string, string> = {},
  cookie = human.cookie,
) {
  const response = await app.request(
    `${PUBLIC_BASE_URL}/v1/workspaces/${human.personalWorkspaceId}/integrations/oauth/start`,
    {
      method: "POST",
      headers: { cookie, "content-type": "application/json", ...extraHeaders },
      body: JSON.stringify({
        definitionId: MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION.id,
        ownership: "personal",
      }),
    },
  );
  const body = (await response.json()) as { authorizationUrl?: string };
  expect(response.status, JSON.stringify(body)).toBe(200);
  return {
    state: new URL(body.authorizationUrl!).searchParams.get("state")!,
    setCookie: response.headers.get("set-cookie"),
  };
}

function bindingValue(setCookie: string | null): string {
  const match = new RegExp(`${OAUTH_BROWSER_BINDING_SECURE_COOKIE}=([^;]+)`).exec(setCookie ?? "");
  if (!match) throw new Error(`no binding cookie in ${setCookie}`);
  return match[1]!;
}

async function finish(app: Hono, state: string, cookie?: string) {
  const response = await app.request(
    `${PUBLIC_BASE_URL}/v1/integrations/provider-oauth/callback?${new URLSearchParams({
      code: "fixture-code",
      state,
    })}`,
    cookie ? { headers: { cookie } } : {},
  );
  expect(response.status).toBe(302);
  return new URL(response.headers.get("location")!);
}

async function connectionCount(human: ManagedHuman): Promise<number> {
  return (await listConnectionsMetadata(client!.db, human.personalWorkspaceId, human.subjectId))
    .length;
}

/** A minimal MCP authorization server: metadata plus a token endpoint. */
function startAuthorizationServer() {
  const tokenRequests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const origin = `http://127.0.0.1:${server.port}`;
      if (url.pathname === "/.well-known/oauth-protected-resource")
        return Response.json({
          resource: "urn:test:mcp",
          authorization_servers: [origin],
          scopes_supported: ["documents:read"],
        });
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return Response.json({
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          client_id_metadata_document_supported: true,
        });
      if (url.pathname === "/token") {
        tokenRequests.push(await request.text());
        return Response.json({
          access_token: "mcp-access-token",
          refresh_token: "mcp-refresh-token",
          token_type: "Bearer",
          expires_in: 3600,
          scope: "documents:read",
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    tokenRequests,
    close: () => server.stop(true),
  };
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-oauth-browser-binding");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("real database required");
    console.warn("[oauth-browser-binding] docker unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

describe("integration OAuth is bound to the browser that started it", () => {
  test("a consent finished in another browser connects nothing; the starting browser still finishes", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const provider = microsoftFixture();
    const app = buildApp(provider.fetch);
    const started = await startOneDrive(app, human);
    expect(started.setCookie).toContain(`${OAUTH_BROWSER_BINDING_SECURE_COOKIE}=`);
    expect(started.setCookie).toContain("HttpOnly");
    expect(started.setCookie).toContain("SameSite=Lax");
    // Host-only on https, so a sibling subdomain cannot plant a binding.
    expect(started.setCookie).toContain("Path=/;");
    expect(started.setCookie).toContain("Secure");
    const binding = bindingValue(started.setCookie);

    // The attacker's consent link, opened by someone with no Opengeni cookie.
    const victim = await finish(app, started.state);
    expect(victim.searchParams.get("integration_oauth")).toBe("error");
    expect(victim.searchParams.get("reason")).toBe("browser_mismatch");
    expect(victim.origin).toBe(PUBLIC_BASE_URL);
    // Another browser's own binding cookie is not this one.
    const other = await finish(
      app,
      started.state,
      `${OAUTH_BROWSER_BINDING_SECURE_COOKIE}=${"A".repeat(43)}`,
    );
    expect(other.searchParams.get("reason")).toBe("browser_mismatch");
    // The starter's value under the plain name, which any sibling subdomain
    // could set, is not the host-only binding.
    const tossed = await finish(app, started.state, `${OAUTH_BROWSER_BINDING_COOKIE}=${binding}`);
    expect(tossed.searchParams.get("reason")).toBe("browser_mismatch");
    expect(provider.tokenRequests).toHaveLength(0);
    expect(await connectionCount(human)).toBe(0);

    // The refused attempts consumed nothing: the starter's browser finishes.
    const owner = await finish(
      app,
      started.state,
      `${OAUTH_BROWSER_BINDING_SECURE_COOKIE}=${binding}`,
    );
    expect(owner.searchParams.get("integration_oauth")).toBe("success");
    expect(provider.tokenRequests).toHaveLength(1);
    expect(await connectionCount(human)).toBe(1);
  });

  test("Your GitHub: a consent finished in another browser stores no token; the starter's browser finishes", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const tokenRequests: string[] = [];
    const github = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === PERSONAL_GITHUB_TOKEN_URL) {
        tokenRequests.push(url);
        return Response.json({ access_token: "gho_binding", token_type: "bearer", scope: "repo" });
      }
      if (url === PERSONAL_GITHUB_USER_URL)
        return Response.json(
          { id: 4242, login: "binding-owner" },
          { headers: { "x-oauth-scopes": "repo" } },
        );
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    const app = buildApp(undefined, github);
    const response = await app.request(
      `${PUBLIC_BASE_URL}/v1/workspaces/${human.personalWorkspaceId}/connections/github/oauth/start`,
      {
        method: "POST",
        headers: { cookie: human.cookie, "content-type": "application/json" },
        body: "{}",
      },
    );
    const body = (await response.json()) as { authorizationUrl?: string };
    expect(response.status, JSON.stringify(body)).toBe(200);
    const state = new URL(body.authorizationUrl!).searchParams.get("state")!;
    const binding = bindingValue(response.headers.get("set-cookie"));
    const finishGitHub = async (cookie?: string) => {
      const callback = await app.request(
        `${PUBLIC_BASE_URL}/v1/integrations/github-personal/oauth/callback?${new URLSearchParams({
          code: "fixture-code",
          state,
        })}`,
        cookie ? { headers: { cookie } } : {},
      );
      expect(callback.status).toBe(302);
      return new URL(callback.headers.get("location")!);
    };

    // The starter's consent link, opened in a browser without its binding.
    const victim = await finishGitHub();
    expect(victim.searchParams.get("github_personal_oauth")).toBe("error");
    expect(victim.searchParams.get("reason")).toBe("browser_mismatch");
    const other = await finishGitHub(`${OAUTH_BROWSER_BINDING_SECURE_COOKIE}=${"A".repeat(43)}`);
    expect(other.searchParams.get("reason")).toBe("browser_mismatch");
    expect(tokenRequests).toHaveLength(0);
    expect(await connectionCount(human)).toBe(0);

    // The refused callbacks consumed nothing: the starter's browser finishes.
    const owner = await finishGitHub(`${OAUTH_BROWSER_BINDING_SECURE_COOKIE}=${binding}`);
    expect(owner.searchParams.get("github_personal_oauth")).toBe("success");
    expect(tokenRequests).toHaveLength(1);
    expect(await connectionCount(human)).toBe(1);
  });

  test("one browser keeps one binding, so connections started side by side all finish", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const app = buildApp(microsoftFixture().fetch);
    const first = await startOneDrive(app, human);
    const binding = bindingValue(first.setCookie);
    const second = await startOneDrive(
      app,
      human,
      {},
      `${human.cookie}; ${OAUTH_BROWSER_BINDING_SECURE_COOKIE}=${binding}`,
    );
    expect(bindingValue(second.setCookie)).toBe(binding);
    const finished = await finish(
      app,
      first.state,
      `${OAUTH_BROWSER_BINDING_SECURE_COOKIE}=${binding}`,
    );
    expect(finished.searchParams.get("integration_oauth")).toBe("success");
  });

  test("Your GitHub from the desktop app: a signed-out browser signs in, then finishes as the starter", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const github = (async (input: string | URL | Request) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url === PERSONAL_GITHUB_TOKEN_URL)
        return Response.json({ access_token: "gho_desktop", token_type: "bearer", scope: "repo" });
      if (url === PERSONAL_GITHUB_USER_URL)
        return Response.json(
          { id: 4343, login: "desktop-owner" },
          { headers: { "x-oauth-scopes": "repo" } },
        );
      return new Response("not found", { status: 404 });
    }) as typeof globalThis.fetch;
    const app = buildApp(undefined, github);
    const response = await app.request(
      `${PUBLIC_BASE_URL}/v1/workspaces/${human.personalWorkspaceId}/connections/github/oauth/start`,
      {
        method: "POST",
        headers: {
          cookie: human.cookie,
          "content-type": "application/json",
          [OPENGENI_DESKTOP_APP_HEADER]: "macos",
        },
        body: "{}",
      },
    );
    const body = (await response.json()) as { authorizationUrl?: string };
    expect(response.status, JSON.stringify(body)).toBe(200);
    const state = new URL(body.authorizationUrl!).searchParams.get("state")!;
    const signIn = new URL(
      (
        await app.request(
          `${PUBLIC_BASE_URL}/v1/integrations/github-personal/oauth/callback?${new URLSearchParams({ code: "fixture-code", state })}`,
        )
      ).headers.get("location")!,
    );
    expect(signIn.pathname).toBe("/connect-continue");
    // The console page resumes this exact callback once the browser signs in.
    const resume = oauthSignInToFinishTarget(signIn.search, PUBLIC_BASE_URL);
    expect(resume).not.toBeNull();
    // Signed in as someone else, it is refused and nothing is stored.
    const someoneElse = await provisionManagedHuman();
    const refused = await app.request(resume!, { headers: { cookie: someoneElse.cookie } });
    expect(new URL(refused.headers.get("location")!).searchParams.get("reason")).toBe(
      "browser_mismatch",
    );
    expect(await connectionCount(human)).toBe(0);
    const resumed = await app.request(resume!, { headers: { cookie: human.cookie } });
    expect(
      new URL(resumed.headers.get("location")!).searchParams.get("github_personal_oauth"),
    ).toBe("success");
    expect(await connectionCount(human)).toBe(1);
  });

  test("a desktop-app start finishes only where the same person is signed in", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const someoneElse = await provisionManagedHuman();
    const provider = microsoftFixture();
    const app = buildApp(provider.fetch);
    // The desktop app's consent opens in the person's own browser, which never
    // saw this response; no cookie is set and the person must be signed in there.
    const started = await startOneDrive(app, human, { [OPENGENI_DESKTOP_APP_HEADER]: "macos" });
    expect(started.setCookie ?? "").not.toContain(OAUTH_BROWSER_BINDING_COOKIE);

    // A browser signed in to no one is sent to sign in first, then back to
    // this same callback; nothing is exchanged before that.
    const signIn = await finish(app, started.state);
    expect(`${signIn.origin}${signIn.pathname}`).toBe(`${PUBLIC_BASE_URL}/connect-continue`);
    const resume = new URL(signIn.searchParams.get("next")!, PUBLIC_BASE_URL);
    expect(resume.pathname).toBe("/v1/integrations/provider-oauth/callback");
    expect(resume.searchParams.get("state")).toBe(started.state);
    expect(resume.searchParams.get("code")).toBe("fixture-code");
    // Signed in as someone else, it is refused.
    expect((await finish(app, started.state, someoneElse.cookie)).searchParams.get("reason")).toBe(
      "browser_mismatch",
    );
    expect(provider.tokenRequests).toHaveLength(0);
    expect(await connectionCount(human)).toBe(0);

    // Signed in as the starter, the resumed callback finishes.
    const resumed = await app.request(resume.toString(), { headers: { cookie: human.cookie } });
    expect(resumed.status).toBe(302);
    const owner = new URL(resumed.headers.get("location")!);
    expect(owner.searchParams.get("integration_oauth")).toBe("success");
    expect(await connectionCount(human)).toBe(1);
  });

  test("a provider's refusal in a signed-out browser is not sent to sign in", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const app = buildApp(microsoftFixture().fetch);
    const started = await startOneDrive(app, human, { [OPENGENI_DESKTOP_APP_HEADER]: "macos" });
    const response = await app.request(
      `${PUBLIC_BASE_URL}/v1/integrations/provider-oauth/callback?${new URLSearchParams({
        error: "access_denied",
        state: started.state,
      })}`,
    );
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location")!).pathname).not.toBe("/connect-continue");
  });

  test("MCP OAuth (the Gmail connector's flow) refuses another browser and finishes in the starter's", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const as = startAuthorizationServer();
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="documents:read"`,
    });
    try {
      const app = buildApp();
      const response = await app.request(
        `${PUBLIC_BASE_URL}/v1/workspaces/${human.personalWorkspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: { cookie: human.cookie, "content-type": "application/json" },
          body: JSON.stringify({
            providerDomain: "mcp.example.com",
            mcpUrl: mcp.url,
            ownership: "personal",
            returnPath: "/integrations",
          }),
        },
      );
      const body = (await response.json()) as { state?: string };
      expect(response.status, JSON.stringify(body)).toBe(200);
      const binding = bindingValue(response.headers.get("set-cookie"));
      const callback = (cookie?: string) =>
        app.request(
          `${PUBLIC_BASE_URL}/v1/integrations/oauth/callback?${new URLSearchParams({
            code: "abc",
            state: body.state!,
          })}`,
          cookie ? { headers: { cookie } } : {},
        );

      const refused = await callback();
      expect(refused.status).toBe(302);
      const refusedLocation = new URL(refused.headers.get("location")!, PUBLIC_BASE_URL);
      expect(refusedLocation.searchParams.get("reason")).toBe("browser_mismatch");
      expect(refusedLocation.searchParams.get("stage")).toBe("state_verify");
      expect(as.tokenRequests).toHaveLength(0);
      expect(await connectionCount(human)).toBe(0);

      const accepted = await callback(`${OAUTH_BROWSER_BINDING_SECURE_COOKIE}=${binding}`);
      const acceptedLocation = new URL(accepted.headers.get("location")!, PUBLIC_BASE_URL);
      expect(acceptedLocation.searchParams.get("integration_oauth")).toBe("success");
      expect(as.tokenRequests).toHaveLength(1);
      expect(await connectionCount(human)).toBe(1);
    } finally {
      mcp.close();
      as.close();
    }
  });
});

describe("a sign-in started in the desktop app finishes in a signed-out browser after it signs in", () => {
  test("MCP OAuth (the Gmail connector's flow) asks the browser to sign in, then finishes as the starter", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const someoneElse = await provisionManagedHuman();
    const as = startAuthorizationServer();
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="documents:read"`,
    });
    try {
      const app = buildApp();
      const response = await app.request(
        `${PUBLIC_BASE_URL}/v1/workspaces/${human.personalWorkspaceId}/connections/oauth/start`,
        {
          method: "POST",
          headers: {
            cookie: human.cookie,
            "content-type": "application/json",
            [OPENGENI_DESKTOP_APP_HEADER]: "macos",
          },
          body: JSON.stringify({
            providerDomain: "mcp.example.com",
            mcpUrl: mcp.url,
            ownership: "personal",
            returnPath: "/integrations",
          }),
        },
      );
      const body = (await response.json()) as { state?: string };
      expect(response.status, JSON.stringify(body)).toBe(200);
      const callbackUrl = `${PUBLIC_BASE_URL}/v1/integrations/oauth/callback?${new URLSearchParams({
        code: "abc",
        state: body.state!,
      })}`;

      // The person's browser, signed in to no one.
      const signedOut = await app.request(callbackUrl);
      expect(signedOut.status).toBe(302);
      const signIn = new URL(signedOut.headers.get("location")!, PUBLIC_BASE_URL);
      expect(signIn.pathname).toBe("/connect-continue");
      const next = signIn.searchParams.get("next")!;
      expect(new URL(next, PUBLIC_BASE_URL).toString()).toBe(callbackUrl);
      expect(as.tokenRequests).toHaveLength(0);

      // Signed in as someone else: refused, still nothing exchanged.
      const other = await app.request(callbackUrl, { headers: { cookie: someoneElse.cookie } });
      const otherLocation = new URL(other.headers.get("location")!, PUBLIC_BASE_URL);
      expect(otherLocation.searchParams.get("reason")).toBe("browser_mismatch");
      expect(as.tokenRequests).toHaveLength(0);

      // After signing in as the starter, the same step finishes.
      const resumed = await app.request(new URL(next, PUBLIC_BASE_URL).toString(), {
        headers: { cookie: human.cookie },
      });
      const resumedLocation = new URL(resumed.headers.get("location")!, PUBLIC_BASE_URL);
      expect(resumedLocation.pathname).toBe("/desktop-return");
      expect(new URL(resumedLocation.searchParams.get("url")!, PUBLIC_BASE_URL).pathname).toBe(
        "/integrations",
      );
      expect(resumedLocation.searchParams.get("integration_oauth")).toBe("success");
      expect(as.tokenRequests).toHaveLength(1);
      expect(await connectionCount(human)).toBe(1);
    } finally {
      mcp.close();
      as.close();
    }
  });
});

describe("the sign-in callback finishes setup, so no page has to load afterwards", () => {
  test("a connect for a capability turns it on in the callback; reconnecting later finds it on", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const as = startAuthorizationServer();
    const mcp = startTestMcpServer({
      requiredAuthorization: "Bearer mcp-access-token",
      unauthorizedAuthenticateHeader: `Bearer resource_metadata="${as.url}/.well-known/oauth-protected-resource", scope="documents:read"`,
    });
    try {
      const app = buildApp();
      const workspace = `${PUBLIC_BASE_URL}/v1/workspaces/${human.personalWorkspaceId}`;
      const created = await app.request(`${workspace}/capabilities`, {
        method: "POST",
        headers: { cookie: human.cookie, "content-type": "application/json" },
        body: JSON.stringify({ kind: "mcp", name: "Docs", endpointUrl: mcp.url }),
      });
      const item = (await created.json()) as { id?: string };
      expect(created.status, JSON.stringify(item)).toBe(201);

      const connect = async (connectionId?: string, desktop = false) => {
        const response = await app.request(`${workspace}/connections/oauth/start`, {
          method: "POST",
          headers: {
            cookie: human.cookie,
            "content-type": "application/json",
            ...(desktop ? { [OPENGENI_DESKTOP_APP_HEADER]: "macos" } : {}),
          },
          body: JSON.stringify({
            providerDomain: "mcp.example.com",
            mcpUrl: mcp.url,
            ownership: "personal",
            capabilityId: item.id,
            ...(connectionId ? { connectionId } : {}),
            returnPath: "/integrations",
          }),
        });
        const body = (await response.json()) as { state?: string };
        expect(response.status, JSON.stringify(body)).toBe(200);
        // The desktop app's consent finishes in the person's signed-in browser.
        const cookie = desktop
          ? human.cookie
          : `${OAUTH_BROWSER_BINDING_SECURE_COOKIE}=${bindingValue(response.headers.get("set-cookie"))}`;
        const finished = await app.request(
          `${PUBLIC_BASE_URL}/v1/integrations/oauth/callback?${new URLSearchParams({
            code: "abc",
            state: body.state!,
          })}`,
          { headers: { cookie } },
        );
        return new URL(finished.headers.get("location")!, PUBLIC_BASE_URL).searchParams;
      };

      // The tab closes right after the redirect: nothing else runs.
      const first = await connect();
      expect(first.get("integration_oauth")).toBe("success");
      expect(first.get("capability")).toBe("enabled");
      const catalog = await app.request(`${workspace}/capabilities`, {
        headers: { cookie: human.cookie },
      });
      const items = ((await catalog.json()) as { items: Array<Record<string, unknown>> }).items;
      expect(items.find((candidate) => candidate.id === item.id)).toMatchObject({
        enabled: true,
        connectionRef: { kind: "oauth2", subjectScope: "subject" },
      });

      // Reconnecting the account later changes nothing that is already right.
      const again = await connect(first.get("connectionId")!);
      expect(again.get("integration_oauth"), again.toString()).toBe("success");
      expect(again.get("capability")).toBe("on");

      // From the desktop app too, with no page loading in the app or the browser.
      const desktop = await connect(first.get("connectionId")!, true);
      expect(desktop.get("integration_oauth"), desktop.toString()).toBe("success");
      expect(desktop.get("capability")).toBe("on");
    } finally {
      mcp.close();
      as.close();
    }
  });
});

describe("connect return URLs stay on this deployment for signed-in people", () => {
  async function begin(
    human: ManagedHuman,
    returnUrl: string,
    headers: Record<string, string> = {},
  ) {
    return await buildApp(microsoftFixture().fetch).request(
      `${PUBLIC_BASE_URL}/v1/workspaces/${human.personalWorkspaceId}/connect/attempts`,
      {
        method: "POST",
        headers: { cookie: human.cookie, "content-type": "application/json", ...headers },
        body: JSON.stringify({
          providerId: MICROSOFT_ONEDRIVE_INTEGRATION_DEFINITION.id,
          ownership: "personal",
          returnUrl,
          idempotencyKey: crypto.randomUUID(),
        }),
      },
    );
  }

  test("an outside returnUrl is refused before any attempt starts", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    for (const returnUrl of [
      "https://evil.example/landing",
      "https://app.example.test.evil.example/landing",
      "http://app.example.test/landing",
      "https://app.example.test@evil.example/landing",
      "https://app.example.test:8443/landing",
    ]) {
      const response = await begin(human, returnUrl);
      expect(response.status, returnUrl).toBe(400);
      expect(await response.text()).toMatch(/own origin|invalid return URL/);
    }
  });

  test("the desktop app, which shows this deployment's console, returns there too", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const desktop = { [OPENGENI_DESKTOP_APP_HEADER]: "macos" };
    expect((await begin(human, "https://evil.example/landing", desktop)).status).toBe(400);
    const own = await begin(human, `${PUBLIC_BASE_URL}/workspaces/x/capabilities`, desktop);
    expect(own.status, await own.clone().text()).toBe(200);
  });

  test("a returnUrl on the deployment's own origin begins the attempt", async () => {
    if (!shared) return;
    const human = await provisionManagedHuman();
    const response = await begin(human, `${PUBLIC_BASE_URL}/workspaces/x/capabilities?tab=1#a`);
    expect(response.status, await response.clone().text()).toBe(200);
  });
});
