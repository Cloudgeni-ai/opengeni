import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { signDelegatedAccessToken, type AccessContext } from "@opengeni/contracts";
import {
  resolveCodexAppsCredentialIdForRun,
  stampDelegatedHumanAuthorization,
} from "@opengeni/core";
import {
  CodexAppsCredentialUnavailable,
  CodexReloginRequired,
  isCodexAppsCredentialUnavailable,
} from "@opengeni/codex";
import {
  createDb,
  decryptEnvironmentValue,
  encryptEnvironmentValue,
  ensureManagedAccessForUserWithOrganizationMemberships,
  synchronizeCanonicalHumanLoginBindings,
  type DbClient,
} from "@opengeni/db";
import {
  buildSubscriptionCoreCodexAppsTokenResolver,
  subscriptionCoreCodexAppsRequestAuth,
  connectSubscriptionCoreCodexConnection,
  getSubscriptionCoreCodexWorkspaceProjection,
  setSubscriptionCoreWorkspaceCodexSource,
  listSubscriptionCoreCodexServingConnections,
  type Database,
  type SubscriptionCoreCodexAppsDeps,
} from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import { createApp } from "../src/app";
import { signCodexRedemptionConfirmation } from "../src/codex-redemption-security";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let available = true;

const PUBLIC_ORIGIN = "http://opengeni.test";
const RUN_ID = crypto.randomUUID();
const OWNER_USER_ID = `owner-${RUN_ID}`;
const OTHER_USER_ID = `other-${RUN_ID}`;
const OWNER_COOKIE = `better-auth.session_token=${OWNER_USER_ID}`;
const ROTATED_OWNER_COOKIE = `better-auth.session_token=${OWNER_USER_ID}-rotated`;
const OTHER_COOKIE = `better-auth.session_token=${OTHER_USER_ID}`;
const DELEGATION_SECRET = "codex-quota-api-delegation-secret";
const settings = testSettings({
  productAccessMode: "managed",
  publicBaseUrl: PUBLIC_ORIGIN,
  betterAuthSecret: "codex-quota-better-auth-secret-at-least-32-bytes",
  delegationSecret: DELEGATION_SECRET,
  environmentsEncryptionKey: Buffer.alloc(32, 42).toString("base64"),
  codexSubscriptionEnabled: true,
  codexConnectedAppsEnabled: true,
});

// Compact setup adapters over the live core connection operations.
type CredentialFixtureInput = {
  accountId: string;
  workspaceId: string;
  credentialEncrypted: string;
  chatgptAccountId: string | null;
  chatgptUserId?: string | null;
  scopes: string | null;
  planType: string | null;
  isFedramp: boolean;
  expiresAt: Date | null;
  lastRefreshAt: Date | null;
  accountEmail?: string | null;
  label?: string | null;
  connectedBySubjectId?: string | null;
};
async function upsertCodexSubscriptionCredential(db: Database, input: CredentialFixtureInput) {
  const result = await connectSubscriptionCoreCodexConnection(db, {
    ...input,
    subjectId: input.connectedBySubjectId ?? `user:${OWNER_USER_ID}`,
    providerAccountId: input.chatgptAccountId,
    providerSubjectId: input.chatgptUserId ?? `fixture:${input.chatgptAccountId}`,
    accountEmail: input.accountEmail ?? null,
    label: input.label ?? null,
  });
  if (result.kind !== "connected") throw new Error(`core fixture refused: ${result.reason}`);
  return result;
}
async function upsertOrganizationCodexSubscriptionCredential(
  db: Database,
  input: Omit<CredentialFixtureInput, "accountId" | "workspaceId"> & {
    organizationId: string;
    actorSubjectId: string;
  },
) {
  const result = await connectSubscriptionCoreCodexConnection(db, {
    ...input,
    accountId: input.organizationId,
    workspaceId: null,
    subjectId: input.actorSubjectId,
    providerAccountId: input.chatgptAccountId,
    providerSubjectId: `fixture:${input.chatgptAccountId}`,
    accountEmail: input.accountEmail ?? null,
    label: input.label ?? null,
  });
  if (result.kind !== "connected") throw new Error(`core fixture refused: ${result.reason}`);
  return result;
}
async function coreTarget(workspaceId: string, connectionId: string) {
  const [row] = await admin`select account_id from workspaces where id = ${workspaceId}`;
  if (!row) throw new Error("fixture workspace missing");
  return { accountId: row.account_id as string, workspaceId, connectionId };
}
async function getWorkspaceCodexSubscriptionSource(db: Database, workspaceId: string) {
  return (
    await getSubscriptionCoreCodexWorkspaceProjection(db, {
      ...(await coreTarget(workspaceId, "")),
      viewerSubjectId: `user:${OWNER_USER_ID}`,
    })
  ).source;
}
async function listCodexAccountStatuses(db: Database, workspaceId: string) {
  return (
    await getSubscriptionCoreCodexWorkspaceProjection(db, {
      ...(await coreTarget(workspaceId, "")),
      viewerSubjectId: `user:${OWNER_USER_ID}`,
    })
  ).accounts;
}
async function setWorkspaceCodexSubscriptionMode(
  db: Database,
  input: Parameters<typeof setSubscriptionCoreWorkspaceCodexSource>[1],
) {
  return await setSubscriptionCoreWorkspaceCodexSource(db, input);
}
async function loadCodexCredentialForRun(
  db: Database,
  _settings: typeof settings,
  workspaceId: string,
  credentialId: string,
) {
  const target = await coreTarget(workspaceId, credentialId);
  const rows = await listSubscriptionCoreCodexServingConnections(db, {
    ...target,
    subjectId: `user:${OWNER_USER_ID}`,
  });
  return rows.some((row) => row.connectionId === credentialId) ? { id: credentialId } : null;
}
function buildCodexAppsTokenResolver(
  db: Database,
  runtimeSettings: typeof settings,
  workspaceId: string,
  credentialId: string,
  deps: SubscriptionCoreCodexAppsDeps = {},
) {
  return {
    getToken: async () =>
      await buildSubscriptionCoreCodexAppsTokenResolver(
        db,
        runtimeSettings,
        await coreTarget(workspaceId, credentialId),
        deps,
      )(),
  };
}
function codexAppsRequestAuth(
  db: Database,
  runtimeSettings: typeof settings,
  input: { workspaceId: string; credentialId: string },
) {
  return {
    withAuthorization: async <T>(
      use: (token: { accessToken: string; chatgptAccountId: string | null }) => Promise<T>,
    ) =>
      await subscriptionCoreCodexAppsRequestAuth(
        db,
        runtimeSettings,
        await coreTarget(input.workspaceId, input.credentialId),
      ).withAuthorization(use),
  };
}
async function withCodexAppsRequestAuthorization<T>(
  db: Database,
  input: { workspaceId: string; credentialId: string },
  use: () => Promise<T>,
) {
  return await codexAppsRequestAuth(db, settings, input).withAuthorization(use);
}

async function acquireDatabase(): Promise<SharedTestDatabase | null> {
  const adminUrl = process.env.OPENGENI_CODEX_QUOTA_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_CODEX_QUOTA_POSTGRES_APP_URL;
  if (!adminUrl || !appUrl) return await acquireSharedTestDatabase("codex-redemption-routes");
  await migrate(adminUrl);
  const nativeAdmin = postgres(adminUrl, { max: 8 });
  await nativeAdmin.unsafe(`
    GRANT USAGE ON SCHEMA public TO opengeni_app;
    GRANT USAGE ON SCHEMA opengeni_private TO opengeni_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO opengeni_app;
    GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA opengeni_private TO opengeni_app;
  `);
  return {
    admin: nativeAdmin,
    adminUrl,
    appUrl,
    release: async () => await nativeAdmin.end().catch(() => undefined),
  };
}

const provider = {
  consumeBodies: [] as Array<{ redeem_request_id: string; credit_id: string }>,
  ambiguousFailures: 0,
  calls: 0,
  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    provider.calls += 1;
    const url = String(input);
    if (url.endsWith("/wham/rate-limit-reset-credits/consume")) {
      const body = JSON.parse(String(init?.body)) as {
        redeem_request_id: string;
        credit_id: string;
      };
      provider.consumeBodies.push(body);
      if (body.credit_id === "credit-ambiguous" && provider.ambiguousFailures++ === 0) {
        throw new Error("injected timeout after provider may have accepted request");
      }
      return json({
        code: body.credit_id === "credit-ambiguous" ? "already_redeemed" : "reset",
        windows_reset: 2,
      });
    }
    if (url.endsWith("/wham/rate-limit-reset-credits")) {
      const now = Date.now();
      return json({
        available_count: 2,
        credits: [
          {
            id: "credit-reset",
            reset_type: "codex_rate_limits",
            status: "available",
            granted_at: new Date(now - 60_000).toISOString(),
            expires_at: new Date(now + 7 * 24 * 60 * 60_000).toISOString(),
            title: "Full reset",
          },
          {
            id: "credit-ambiguous",
            reset_type: "codex_rate_limits",
            status: "available",
            granted_at: new Date(now - 60_000).toISOString(),
            expires_at: new Date(now + 8 * 24 * 60 * 60_000).toISOString(),
            title: "Second reset",
          },
          // Upstream available_count counts only available rows; detail history
          // can also contain redeemed/redeeming rows and remains complete.
          {
            id: "credit-already-used",
            reset_type: "codex_rate_limits",
            status: "redeemed",
            granted_at: new Date(now - 2 * 60_000).toISOString(),
            expires_at: new Date(now + 6 * 24 * 60 * 60_000).toISOString(),
            title: "Earlier reset",
          },
        ],
      });
    }
    if (url.endsWith("/wham/usage")) {
      return json({
        plan_type: "pro",
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: {
            used_percent: 25,
            reset_at: Math.floor(Date.now() / 1000) + 3600,
            limit_window_seconds: 18_000,
          },
          secondary_window: {
            used_percent: 10,
            reset_at: Math.floor(Date.now() / 1000) + 86_400,
            limit_window_seconds: 604_800,
          },
        },
        rate_limit_reset_credits: { available_count: 2 },
      });
    }
    throw new Error(`unexpected provider request ${url}`);
  },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function cookieSession(headers: Headers) {
  const cookie = headers.get("cookie");
  if (cookie === OWNER_COOKIE || cookie === ROTATED_OWNER_COOKIE) {
    return {
      session: {
        id:
          cookie === ROTATED_OWNER_COOKIE
            ? `session-${OWNER_USER_ID}-rotated`
            : `session-${OWNER_USER_ID}`,
        userId: OWNER_USER_ID,
        expiresAt: new Date(Date.now() + 60_000),
      },
      user: {
        id: OWNER_USER_ID,
        email: `${OWNER_USER_ID}@example.com`,
        name: "Owner",
      },
    };
  }
  if (cookie === OTHER_COOKIE) {
    return {
      session: {
        id: `session-${OTHER_USER_ID}`,
        userId: OTHER_USER_ID,
        expiresAt: new Date(Date.now() + 60_000),
      },
      user: {
        id: OTHER_USER_ID,
        email: `${OTHER_USER_ID}@example.com`,
        name: "Other admin",
      },
    };
  }
  return null;
}

function app(
  options: {
    appSettings?: typeof settings;
    codexFetch?: typeof fetch;
  } = {},
) {
  return createApp({
    settings: options.appSettings ?? settings,
    db: client.db,
    bus: {} as never,
    workflowClient: {} as never,
    managedAuth: {
      handler: async () => new Response("not used", { status: 404 }),
      api: {
        getSession: async ({ headers }: { headers: Headers }) => ({
          headers: new Headers(),
          response: cookieSession(headers),
        }),
      },
    } as any,
    codexFetch: options.codexFetch ?? (provider.fetch.bind(provider) as typeof fetch),
  });
}

function browserHeaders(cookie = OWNER_COOKIE): Record<string, string> {
  return {
    cookie,
    origin: PUBLIC_ORIGIN,
    "sec-fetch-site": "same-origin",
    "content-type": "application/json",
  };
}

async function prepare(
  api: ReturnType<typeof app>,
  workspaceId: string,
  credentialId: string,
  creditId: string,
  attemptId = crypto.randomUUID(),
  headers = browserHeaders(),
) {
  const response = await api.request(
    `/v1/workspaces/${workspaceId}/codex/accounts/${credentialId}/reset-credits/prepare`,
    { method: "POST", headers, body: JSON.stringify({ attemptId, creditId }) },
  );
  return {
    response,
    attemptId,
    body: (await response.json().catch(() => ({}))) as any,
  };
}

function encryptedCodexTokens(accessToken: string, refreshToken: string): string {
  return encryptEnvironmentValue(
    Buffer.from(settings.environmentsEncryptionKey!, "base64"),
    JSON.stringify({ access_token: accessToken, refresh_token: refreshToken, id_token: "id" }),
  );
}

/** A workspace whose owner may manage Apps, with designation-ready credentials. */
async function appsRoutingFixture(api: ReturnType<typeof app>) {
  const access = await api.request("/v1/access/me", { headers: { cookie: OWNER_COOKIE } });
  const accountId = ((await access.json()) as AccessContext).defaultAccountId!;
  const workspaceId = crypto.randomUUID();
  await admin`
    insert into workspaces (id, account_id, name)
    values (${workspaceId}, ${accountId}, ${`apps-routing-${workspaceId}`})`;
  await admin`
    insert into workspace_memberships (
      account_id, workspace_id, subject_id, subject_label, role, permissions
    ) values (
      ${accountId}, ${workspaceId}, ${`user:${OWNER_USER_ID}`}, 'Apps owner', 'member',
      ${admin.json(["workspace:read", "connections:write"])}
    )`;
  const connect = async (label: string, expiresAt: Date) =>
    await upsertCodexSubscriptionCredential(client.db, {
      accountId,
      workspaceId,
      credentialEncrypted: encryptedCodexTokens(`${label}-token`, `${label}-refresh-1`),
      chatgptAccountId: `${label}-${crypto.randomUUID()}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt,
      lastRefreshAt: new Date(Date.now() - 60 * 60_000),
      connectedBySubjectId: `user:${OWNER_USER_ID}`,
    });
  const connectOrganization = async () => {
    const connection = await upsertOrganizationCodexSubscriptionCredential(client.db, {
      organizationId: accountId,
      actorSubjectId: `user:${OWNER_USER_ID}`,
      credentialEncrypted: encryptedCodexTokens("org-token", "org-refresh-1"),
      chatgptAccountId: `org-${crypto.randomUUID()}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() - 60_000),
      lastRefreshAt: new Date(Date.now() - 60 * 60_000),
    });
    // Keep this organization's test connection out of sibling fixtures while
    // retaining organization management and the organization inference source.
    await admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${accountId}, true),
        set_config('opengeni.subject_id', ${`user:${OWNER_USER_ID}`}, true)`;
      await tx`update subscription_connections set scope_kind = 'workspaces'
        where id = ${connection.id}`;
    });
    await admin`insert into subscription_connection_workspaces
      (account_id, connection_id, workspace_id)
      values (${accountId}, ${connection.id}, ${workspaceId})`;
    return connection;
  };
  const designate = async (credentialId: string, expectedVersion: number) => {
    const response = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "POST",
      headers: browserHeaders(OWNER_COOKIE),
      body: JSON.stringify({ accountId: credentialId, expectedVersion }),
    });
    expect(response.status).toBe(200);
    return ((await response.json()) as { version: number }).version;
  };
  // New work stops using the workspace's own accounts: each is switched off
  // for inference, so only the organization's serve it.
  const routeToOrganization = async () => {
    await admin`update subscription_connections set allocator_enabled = false
      where account_id = ${accountId} and managed_by_workspace_id = ${workspaceId}`;
  };
  return { accountId, workspaceId, connect, connectOrganization, designate, routeToOrganization };
}

async function credentialRow(credentialId: string) {
  const [row] = await admin<
    { version: number; status: string; credential_encrypted: string }[]
  >`select refresh_generation as version, status, credential_encrypted
    from subscription_connections where id = ${credentialId}`;
  return { ...row!, version: Number(row!.version) };
}

function storedTokens(row: { credential_encrypted: string }) {
  return JSON.parse(
    decryptEnvironmentValue(
      Buffer.from(settings.environmentsEncryptionKey!, "base64"),
      row.credential_encrypted,
    ),
  ) as { access_token: string; refresh_token: string };
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected rejection");
}

beforeAll(async () => {
  shared = await acquireDatabase();
  if (!shared) {
    available = false;
    if (process.env.OPENGENI_REQUIRE_CODEX_QUOTA_POSTGRES === "1") {
      throw new Error("Codex quota API security tests require real PostgreSQL");
    }
    console.warn("[codex-redemption-routes] postgres unavailable, skipping");
    return;
  }
  admin = shared.admin;
  // Keep the seeded enabled core gate: these are current HTTP/authority tests.
  client = createDb(shared.appUrl, { max: 16 });

  for (const userId of [OWNER_USER_ID, OTHER_USER_ID]) {
    await admin`
      insert into auth_users (id, name, email, email_verified)
      values (
        ${userId},
        ${userId === OWNER_USER_ID ? "Owner" : "Other admin"},
        ${`${userId}@example.com`},
        true
      )
    `;
    await admin`
      insert into auth_identities (id, user_id, provider_id, account_id)
      values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})
    `;
    // Before 0348 the managed-cookie access resolver materialised each of these
    // organizations implicitly on the first `/v1/access/me`. The post-sign-in
    // onboarding gate replaces that implicit provisioning, so the fixture now
    // states the premise these Codex tests always relied on.
    await ensureManagedAccessForUserWithOrganizationMemberships(client.db, {
      userId,
      email: `${userId}@example.com`,
      name: userId === OWNER_USER_ID ? "Owner" : "Other admin",
      emailVerified: true,
    });
    const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
    const sessionIds =
      userId === OWNER_USER_ID
        ? [`session-${OWNER_USER_ID}`, `session-${OWNER_USER_ID}-rotated`]
        : [`session-${OTHER_USER_ID}`];
    for (const sessionId of sessionIds) {
      await admin`
        insert into auth_sessions (
          id, user_id, token, expires_at,
          identity_id, identity_revision, auth_revision
        ) values (
          ${sessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
          ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
        )
      `;
    }
  }
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

describe("Codex quota managed-cookie-only reset redemption API", () => {
  test("managed-cookie device connect start and poll refuse cross-origin browser mutations", async () => {
    if (!available) return;
    const api = app();
    const { workspaceId } = await appsRoutingFixture(api);
    for (const operation of ["start", "poll"]) {
      const response = await api.request(
        `/v1/workspaces/${workspaceId}/codex/connect/${operation}`,
        {
          method: "POST",
          headers: { ...browserHeaders(), origin: "https://other.example.test" },
          body: JSON.stringify({ state: "untrusted" }),
        },
      );
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("same-origin");
    }
  });
  test("SUB-APPS-01: a workspace Apps designation under organization routing loads its token, persists refreshes, and can be cleared", async () => {
    if (!available) return;
    const api = app();
    const fixture = await appsRoutingFixture(api);
    const { workspaceId } = fixture;
    const designated = await fixture.connect("apps", new Date(Date.now() - 60_000));
    const designationVersion = await fixture.designate(designated.id, 0);
    await fixture.connectOrganization();
    await fixture.routeToOrganization();

    // Inference routing now excludes the workspace credential (control); the
    // Apps designation is still the executable Apps authority.
    expect(await loadCodexCredentialForRun(client.db, settings, workspaceId, designated.id)).toBe(
      null,
    );
    expect(await resolveCodexAppsCredentialIdForRun(client.db, workspaceId)).toBe(designated.id);

    const before = await credentialRow(designated.id);
    const refreshed: string[] = [];
    const token = await buildCodexAppsTokenResolver(
      client.db,
      settings,
      workspaceId,
      designated.id,
      {
        refresh: async (refreshToken) => {
          refreshed.push(refreshToken);
          return { accessToken: "apps-fresh-token", refreshToken: "apps-refresh-2" };
        },
      },
    ).getToken();
    expect(token.accessToken).toBe("apps-fresh-token");
    expect(refreshed).toEqual(["apps-refresh-1"]);
    const after = await credentialRow(designated.id);
    expect(after.version).toBe(before.version + 1);
    expect(after.status).toBe("active");
    expect(storedTokens(after)).toMatchObject({
      access_token: "apps-fresh-token",
      refresh_token: "apps-refresh-2",
    });

    // The runtime request path uses the persisted token without another refresh
    // and rechecks the designation before handing the bearer to dispatch.
    const requestAuth = codexAppsRequestAuth(client.db, settings, {
      workspaceId,
      credentialId: designated.id,
    });
    expect((await requestAuth.withAuthorization(async (bearer) => bearer)).accessToken).toBe(
      "apps-fresh-token",
    );
    expect((await credentialRow(designated.id)).version).toBe(after.version);

    // Turning Apps off is reported as possible and works in organization mode.
    const accounts = await api.request(`/v1/workspaces/${workspaceId}/codex/accounts`, {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(accounts.status).toBe(200);
    expect(((await accounts.json()) as any).apps).toMatchObject({
      credentialId: designated.id,
      version: designationVersion,
      canDisable: true,
    });
    const cleared = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "DELETE",
      headers: browserHeaders(OWNER_COOKIE),
      body: JSON.stringify({ expectedVersion: designationVersion }),
    });
    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({ credentialId: null, version: 0, changed: true });
    expect(await resolveCodexAppsCredentialIdForRun(client.db, workspaceId)).toBeNull();
    const afterClear = await api.request(`/v1/workspaces/${workspaceId}/codex/accounts`, {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(((await afterClear.json()) as any).apps).toMatchObject({
      credentialId: null,
      canDisable: false,
    });

    // A cleared designation is classified as unavailable, not a refresh failure.
    const revoked = await rejection(requestAuth.withAuthorization(async (bearer) => bearer));
    expect(revoked).toBeInstanceOf(CodexAppsCredentialUnavailable);

    // A stale opaque version cannot designate after a clear (which projects 0).
    const redesignate = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "POST",
      headers: browserHeaders(OWNER_COOKIE),
      body: JSON.stringify({ accountId: designated.id, expectedVersion: designationVersion }),
    });
    expect(redesignate.status).toBe(409);
  });

  test("SUB-APPS-01: organization routing cannot reach a credential that is not the Apps designation", async () => {
    if (!available) return;
    const api = app();
    const fixture = await appsRoutingFixture(api);
    const { workspaceId } = fixture;
    const designated = await fixture.connect("apps", new Date(Date.now() + 60 * 60_000));
    const sibling = await fixture.connect("sibling", new Date(Date.now() - 60_000));
    await fixture.designate(designated.id, 0);
    const organization = await fixture.connectOrganization();
    await fixture.routeToOrganization();

    // A different workspace's own designated credential.
    const foreign = await appsRoutingFixture(api);
    const foreignDesignated = await foreign.connect("foreign", new Date(Date.now() - 60_000));
    await foreign.designate(foreignDesignated.id, 0);

    // The organization credential is in this workspace's effective inference
    // pool, but that never makes it reachable as Apps.
    expect(
      (await loadCodexCredentialForRun(client.db, settings, workspaceId, organization.id))?.id,
    ).toBe(organization.id);

    for (const credentialId of [organization.id, sibling.id, foreignDesignated.id]) {
      const before = await admin<{ version: number }[]>`
        select refresh_generation as version from subscription_connections where id = ${credentialId}`;
      let refreshCalls = 0;
      const tokenError = await rejection(
        buildCodexAppsTokenResolver(client.db, settings, workspaceId, credentialId, {
          refresh: async () => {
            refreshCalls += 1;
            return { accessToken: "must-not-be-used", refreshToken: "must-not-be-used" };
          },
        }).getToken(),
      );
      expect(isCodexAppsCredentialUnavailable(tokenError)).toBe(true);
      expect(refreshCalls).toBe(0);
      const requestError = await rejection(
        codexAppsRequestAuth(client.db, settings, { workspaceId, credentialId }).withAuthorization(
          async (bearer) => bearer,
        ),
      );
      expect(isCodexAppsCredentialUnavailable(requestError)).toBe(true);
      const after = await admin<{ version: number }[]>`
        select refresh_generation as version from subscription_connections where id = ${credentialId}`;
      expect(after[0]!.version).toBe(before[0]!.version);
    }

    // Positive control: the exact designation is reachable.
    expect(
      (
        await codexAppsRequestAuth(client.db, settings, {
          workspaceId,
          credentialId: designated.id,
        }).withAuthorization(async (bearer) => bearer)
      ).accessToken,
    ).toBe("apps-token");

    // The designation cannot outlive the connection's current workspace scope.
    await admin`delete from subscription_connection_workspaces
      where workspace_id = ${workspaceId} and connection_id = ${designated.id}`;
    const ownerRevoked = await rejection(
      buildCodexAppsTokenResolver(client.db, settings, workspaceId, designated.id).getToken(),
    );
    expect(isCodexAppsCredentialUnavailable(ownerRevoked)).toBe(true);
  });

  test("SUB-APPS-01: an Apps refresh persists its rotated tokens when the designation is cleared mid-refresh, and clearing works with subscriptions disabled", async () => {
    if (!available) return;
    const api = app();
    const fixture = await appsRoutingFixture(api);
    const { accountId, workspaceId } = fixture;
    const designated = await fixture.connect("apps", new Date(Date.now() - 60_000));
    const designationVersion = await fixture.designate(designated.id, 0);
    await setWorkspaceCodexSubscriptionMode(client.db, {
      accountId,
      workspaceId,
      subjectId: `user:${OWNER_USER_ID}`,
      mode: "disabled",
    });
    expect(
      (await getWorkspaceCodexSubscriptionSource(client.db, workspaceId)).effectiveSource,
    ).toBe("disabled");
    const accounts = await api.request(`/v1/workspaces/${workspaceId}/codex/accounts`, {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(((await accounts.json()) as any).apps).toMatchObject({
      credentialId: designated.id,
      canDisable: true,
    });

    const before = await credentialRow(designated.id);
    let clearStatus = 0;
    const token = await buildCodexAppsTokenResolver(
      client.db,
      settings,
      workspaceId,
      designated.id,
      {
        // The provider has spent apps-refresh-1 by the time Apps is turned off.
        refresh: async () => {
          const cleared = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
            method: "DELETE",
            headers: browserHeaders(OWNER_COOKIE),
            body: JSON.stringify({ expectedVersion: designationVersion }),
          });
          clearStatus = cleared.status;
          return { accessToken: "apps-rotated-token", refreshToken: "apps-refresh-2" };
        },
      },
    ).getToken();
    expect(clearStatus).toBe(200);
    expect(token.accessToken).toBe("apps-rotated-token");
    const after = await credentialRow(designated.id);
    expect(after.version).toBe(before.version + 1);
    expect(after.status).toBe("active");
    expect(storedTokens(after)).toMatchObject({
      access_token: "apps-rotated-token",
      refresh_token: "apps-refresh-2",
    });

    // The persisted rotation grants no use: the cleared designation is unavailable.
    expect(await resolveCodexAppsCredentialIdForRun(client.db, workspaceId)).toBeNull();
    const revoked = await rejection(
      codexAppsRequestAuth(client.db, settings, {
        workspaceId,
        credentialId: designated.id,
      }).withAuthorization(async (bearer) => bearer),
    );
    expect(isCodexAppsCredentialUnavailable(revoked)).toBe(true);
  });

  test("SUB-APPS-01: a permanent Apps refresh failure under organization routing stamps needs_relogin and stays a relogin, not unavailable", async () => {
    if (!available) return;
    const api = app();
    const fixture = await appsRoutingFixture(api);
    const { workspaceId } = fixture;
    const designated = await fixture.connect("apps", new Date(Date.now() - 60_000));
    await fixture.designate(designated.id, 0);
    await fixture.connectOrganization();
    await fixture.routeToOrganization();

    const before = await credentialRow(designated.id);
    const refreshFailure = await rejection(
      buildCodexAppsTokenResolver(client.db, settings, workspaceId, designated.id, {
        refresh: async () => {
          throw new CodexReloginRequired("refresh token was revoked");
        },
      }).getToken(),
    );
    expect(refreshFailure).toBeInstanceOf(CodexReloginRequired);
    expect(isCodexAppsCredentialUnavailable(refreshFailure)).toBe(false);
    const after = await credentialRow(designated.id);
    expect(after.status).toBe("needs_relogin");
    expect(after.version).toBe(before.version);

    // Later attempts still describe a relogin of the designated account.
    const later = await rejection(
      buildCodexAppsTokenResolver(client.db, settings, workspaceId, designated.id).getToken(),
    );
    expect(later).toBeInstanceOf(CodexReloginRequired);
    expect(isCodexAppsCredentialUnavailable(later)).toBe(false);

    // The request-time recheck classifies the same state as a relogin too.
    const atDispatch = await rejection(
      withCodexAppsRequestAuthorization(
        client.db,
        { workspaceId, credentialId: designated.id },
        async () => "must-not-send",
      ),
    );
    expect(atDispatch).toBeInstanceOf(CodexReloginRequired);
  });

  test("an actual Better Auth sign-in cookie can prepare its owning credential", async () => {
    if (!available) return;
    const actualSettings = testSettings({
      databaseUrl: shared!.adminUrl,
      productAccessMode: "managed",
      publicBaseUrl: PUBLIC_ORIGIN,
      betterAuthSecret: "codex-quota-real-better-auth-secret-32-bytes",
      environmentsEncryptionKey: settings.environmentsEncryptionKey,
      codexSubscriptionEnabled: true,
    });
    const actual = createApp({
      settings: actualSettings,
      db: client.db,
      bus: {} as never,
      workflowClient: {} as never,
      codexFetch: provider.fetch.bind(provider) as typeof fetch,
    });
    const email = `codex-quota-real-${crypto.randomUUID()}@example.com`;
    const password = "password1234";
    const signup = await actual.request("/v1/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Real Codex quota Owner", email, password }),
    });
    await settleDeferredManagedAuthEmails();
    expect(signup.status).toBeGreaterThanOrEqual(200);
    expect(signup.status).toBeLessThan(300);
    await admin`update auth_users set email_verified = true where email = ${email}`;
    // After 0348 a real signup is an account create only: the organization is
    // created by the separate post-sign-in onboarding lifecycle, not implicitly
    // by the first `/v1/access/me`. This Codex test is about credential
    // ownership, not onboarding, so complete that step for the real user.
    const [signedUp] = await admin<Array<{ id: string }>>`
      select id from auth_users where email = ${email}`;
    await ensureManagedAccessForUserWithOrganizationMemberships(client.db, {
      userId: signedUp!.id,
      email,
      name: "Real Codex quota Owner",
      emailVerified: true,
    });
    const signin = await actual.request("/v1/auth/sign-in/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email, password, rememberMe: true }),
    });
    expect(signin.status).toBeGreaterThanOrEqual(200);
    expect(signin.status).toBeLessThan(300);
    const cookie = signin.headers.get("set-cookie");
    expect(cookie).toBeTruthy();

    const [agedSession] = await admin`
      update auth_sessions
      set expires_at = now() + interval '5 days',
          updated_at = now() - interval '2 days'
      where user_id = (select id from auth_users where email = ${email})
      returning expires_at`;
    expect(agedSession).toBeTruthy();

    const access = await actual.request("/v1/access/me", {
      headers: { cookie: cookie! },
    });
    expect(access.status).toBe(200);
    const renewedCookie = access.headers
      .getSetCookie()
      .find((value) => value.includes("session_token="));
    expect(renewedCookie).toBeTruthy();
    const [refreshedSession] = await admin`
      select expires_at
      from auth_sessions
      where user_id = (select id from auth_users where email = ${email})`;
    expect(refreshedSession!.expires_at.getTime()).toBeGreaterThan(
      agedSession!.expires_at.getTime(),
    );

    const context = (await access.json()) as AccessContext;
    const ownerSubject = context.workspaceGrants[0]!.subjectId;
    expect(ownerSubject).toStartWith("user:");
    const key = Buffer.from(actualSettings.environmentsEncryptionKey!, "base64");
    const connected = await upsertCodexSubscriptionCredential(client.db, {
      accountId: context.defaultAccountId!,
      workspaceId: context.defaultWorkspaceId!,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "token",
          refresh_token: "refresh",
          id_token: "id",
        }),
      ),
      chatgptAccountId: `real-cookie-${crypto.randomUUID()}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: ownerSubject,
    });
    const consumeBefore = provider.consumeBodies.length;
    const prepared = await prepare(
      actual,
      context.defaultWorkspaceId!,
      connected.id,
      "credit-reset",
      crypto.randomUUID(),
      browserHeaders(renewedCookie!),
    );
    expect(prepared.response.status).toBe(200);
    expect(prepared.body.confirmationToken).toBeString();
    expect(provider.consumeBodies).toHaveLength(consumeBefore);
  }, 60_000);

  test("redemption fails closed when the deployment has no configured public origin", async () => {
    if (!available) return;
    const access = await app().request("/v1/access/me", {
      headers: { cookie: OWNER_COOKIE },
    });
    const context = (await access.json()) as AccessContext;
    const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
    const account = await upsertCodexSubscriptionCredential(client.db, {
      accountId: context.defaultAccountId!,
      workspaceId: context.defaultWorkspaceId!,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({ access_token: "token", refresh_token: "refresh", id_token: "id" }),
      ),
      chatgptAccountId: `origin-fail-closed-${crypto.randomUUID()}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: `user:${OWNER_USER_ID}`,
    });
    const unconfigured = app({
      appSettings: { ...settings, publicBaseUrl: undefined },
    });
    const callsBefore = provider.calls;
    const response = await unconfigured.request(
      `http://attacker-controlled.test/v1/workspaces/${context.defaultWorkspaceId}/codex/accounts/${account.id}/reset-credits/prepare`,
      {
        method: "POST",
        headers: {
          ...browserHeaders(),
          host: "attacker-controlled.test",
          origin: "http://attacker-controlled.test",
        },
        body: JSON.stringify({
          attemptId: crypto.randomUUID(),
          creditId: "credit-reset",
        }),
      },
    );
    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toMatchObject({
      error: {
        status: 503,
        code: "upstream_unavailable",
        message: "The workspace is temporarily unavailable — retry.",
        retryable: true,
      },
    });
    expect(JSON.stringify(body)).not.toContain("managed browser origin is not configured");
    expect(provider.calls).toBe(callsBefore);
  });

  test("Codex Apps is core-admin enabled, scoped-disableable, browser-only, and opaque-version OCC-safe", async () => {
    if (!available) return;
    const api = app();
    const access = await api.request("/v1/access/me", { headers: { cookie: OWNER_COOKIE } });
    const context = (await access.json()) as AccessContext;
    const accountId = context.defaultAccountId!;
    const workspaceId = crypto.randomUUID();
    await admin`
      insert into workspaces (id, account_id, name)
      values (${workspaceId}, ${accountId}, ${`apps-api-${workspaceId}`})`;
    await admin`
      insert into workspace_memberships (
        account_id, workspace_id, subject_id, subject_label, role, permissions
      ) values
        (
          ${accountId}, ${workspaceId}, ${`user:${OWNER_USER_ID}`}, 'Apps owner', 'member',
          ${admin.json(["workspace:read", "connections:write"])}
        ),
        (
          ${accountId}, ${workspaceId}, ${`user:${OTHER_USER_ID}`}, 'Apps manager', 'member',
          ${admin.json(["workspace:read", "connections:write"])}
        )`;
    const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
    const connected = await upsertCodexSubscriptionCredential(client.db, {
      accountId,
      workspaceId,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({ access_token: "apps-token", refresh_token: "refresh", id_token: "id" }),
      ),
      chatgptAccountId: `apps-api-${crypto.randomUUID()}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: `user:${OWNER_USER_ID}`,
    });

    const callsBefore = provider.calls;
    const initial = await api.request(`/v1/workspaces/${workspaceId}/codex/accounts`, {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(initial.status).toBe(200);
    const initialBody = (await initial.json()) as any;
    expect(initialBody.apps).toMatchObject({
      available: true,
      credentialId: null,
      version: 0,
      canDisable: false,
    });
    expect(
      initialBody.accounts.find((row: { id: string }) => row.id === connected.id),
    ).toMatchObject({
      id: connected.id,
      appsDesignated: false,
      canEnableApps: true,
    });

    const enabled = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "POST",
      headers: browserHeaders(OWNER_COOKIE),
      body: JSON.stringify({ accountId: connected.id, expectedVersion: 0 }),
    });
    expect(enabled.status).toBe(200);
    const enabledBody = (await enabled.json()) as { version: number };
    const designationVersion = enabledBody.version;
    expect(designationVersion).toBeGreaterThan(0);
    expect(enabledBody).toMatchObject({
      credentialId: connected.id,
      version: designationVersion,
      changed: true,
    });

    await admin`
      update workspace_memberships
      set permissions = ${admin.json(["workspace:read"])}
      where workspace_id = ${workspaceId} and subject_id = ${`user:${OTHER_USER_ID}`}`;
    const unscopedDisable = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "DELETE",
      headers: browserHeaders(OTHER_COOKIE),
      body: JSON.stringify({ expectedVersion: designationVersion }),
    });
    expect(unscopedDisable.status).toBe(403);
    await admin`
      update workspace_memberships
      set role = 'admin', permissions = ${admin.json(["workspace:admin"])}
      where workspace_id = ${workspaceId} and subject_id = ${`user:${OTHER_USER_ID}`}`;

    const bearer = await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId,
      workspaceId,
      subjectId: `user:${OWNER_USER_ID}`,
      permissions: ["connections:write"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const bearerAttempt = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "DELETE",
      headers: {
        ...browserHeaders(OWNER_COOKIE),
        authorization: `Bearer ${bearer}`,
      },
      body: JSON.stringify({ expectedVersion: designationVersion }),
    });
    expect(bearerAttempt.status).toBe(403);
    const crossSiteAttempt = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "DELETE",
      headers: { ...browserHeaders(OWNER_COOKIE), origin: "https://attacker.test" },
      body: JSON.stringify({ expectedVersion: designationVersion }),
    });
    expect(crossSiteAttempt.status).toBe(403);

    const disabledByManager = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "DELETE",
      headers: browserHeaders(OTHER_COOKIE),
      body: JSON.stringify({ expectedVersion: designationVersion }),
    });
    expect(disabledByManager.status).toBe(200);
    expect(await disabledByManager.json()).toMatchObject({
      credentialId: null,
      version: 0,
      changed: true,
    });

    await admin`update workspace_memberships set role = 'member',
      permissions = ${admin.json(["workspace:read"])}
      where workspace_id = ${workspaceId} and subject_id = ${`user:${OTHER_USER_ID}`}`;
    const otherCannotEnable = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "POST",
      headers: browserHeaders(OTHER_COOKIE),
      body: JSON.stringify({ accountId: connected.id, expectedVersion: 0 }),
    });
    expect(otherCannotEnable.status).toBe(403);

    const reenabled = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "POST",
      headers: browserHeaders(OWNER_COOKIE),
      body: JSON.stringify({ accountId: connected.id, expectedVersion: 0 }),
    });
    expect(reenabled.status).toBe(200);
    const reenabledVersion = ((await reenabled.json()) as { version: number }).version;
    expect(reenabledVersion).toBeGreaterThan(designationVersion);
    expect(await resolveCodexAppsCredentialIdForRun(client.db, workspaceId)).toBe(connected.id);

    // Current scope, not a historical connector identity, authorizes use.
    await admin`delete from subscription_connection_workspaces
      where workspace_id = ${workspaceId} and connection_id = ${connected.id}`;
    expect(await resolveCodexAppsCredentialIdForRun(client.db, workspaceId)).toBeNull();
    await admin`insert into subscription_connection_workspaces
      (account_id, workspace_id, connection_id)
      values (${accountId}, ${workspaceId}, ${connected.id})`;
    expect(await resolveCodexAppsCredentialIdForRun(client.db, workspaceId)).toBe(connected.id);

    const staleReplay = await api.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "POST",
      headers: browserHeaders(OWNER_COOKIE),
      body: JSON.stringify({ accountId: connected.id, expectedVersion: 0 }),
    });
    expect(staleReplay.status).toBe(409);
    expect(provider.calls).toBe(callsBefore);

    const disabledApi = app({
      appSettings: { ...settings, codexConnectedAppsEnabled: false },
    });
    const disabledRead = await disabledApi.request(`/v1/workspaces/${workspaceId}/codex/accounts`, {
      headers: { cookie: OWNER_COOKIE },
    });
    const disabledReadBody = (await disabledRead.json()) as any;
    expect(disabledReadBody.apps.available).toBe(false);
    expect(
      disabledReadBody.accounts.find((row: { id: string }) => row.id === connected.id)
        .canEnableApps,
    ).toBe(false);
    const disabledEnable = await disabledApi.request(`/v1/workspaces/${workspaceId}/codex/apps`, {
      method: "POST",
      headers: browserHeaders(OWNER_COOKIE),
      body: JSON.stringify({ accountId: connected.id, expectedVersion: reenabledVersion }),
    });
    expect(disabledEnable.status).toBe(409);

    const accessAfterSharedWorkspace = await api.request("/v1/access/me", {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(accessAfterSharedWorkspace.status).toBe(200);
    expect((await accessAfterSharedWorkspace.json()) as AccessContext).toMatchObject({
      defaultAccountId: accountId,
      defaultWorkspaceId: context.defaultWorkspaceId,
    });
  });

  test("core administrators can prepare shared reset credits; overview/allocator never consume and foreign/nonhuman auth fail closed", async () => {
    if (!available) return;
    provider.calls = 0;
    provider.consumeBodies = [];
    provider.ambiguousFailures = 0;
    const api = app();
    const access = await api.request("/v1/access/me", {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(access.status).toBe(200);
    const context = (await access.json()) as AccessContext;
    const workspaceId = context.defaultWorkspaceId!;
    const accountId = context.defaultAccountId!;
    const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
    const connected = await upsertCodexSubscriptionCredential(client.db, {
      accountId,
      workspaceId,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "token",
          refresh_token: "refresh",
          id_token: "id",
        }),
      ),
      chatgptAccountId: `api-${crypto.randomUUID()}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: `user:${OWNER_USER_ID}`,
    });
    await admin`
      insert into workspace_memberships (
        account_id, workspace_id, subject_id, subject_label, role, permissions
      ) values (
        ${accountId}, ${workspaceId}, ${`user:${OTHER_USER_ID}`}, 'Other admin', 'admin',
        ${admin.json(["workspace:admin"])}
      ) on conflict (subject_id, workspace_id) do update
        set permissions = excluded.permissions, role = excluded.role`;

    const overview = await api.request(`/v1/workspaces/${workspaceId}/codex/overview`, {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(overview.status).toBe(200);
    const overviewBody = (await overview.json()) as any;
    expect(overviewBody.accounts[connected.id].canRedeem).toBe(true);
    expect(overviewBody.accounts[connected.id].redemptionAccess).toEqual({
      ownership: "current_human",
      canClaimUnownedViaReconnect: false,
    });
    expect(overviewBody.accounts[connected.id].resetCredits).toMatchObject({
      detailState: "detailed",
      detailsComplete: true,
      availableCount: 2,
    });
    expect(
      overviewBody.accounts[connected.id].resetCredits.credits.map(
        (credit: { status: string; actionable: boolean }) => ({
          status: credit.status,
          actionable: credit.actionable,
        }),
      ),
    ).toEqual([
      { status: "redeemed", actionable: false },
      { status: "available", actionable: true },
      { status: "available", actionable: true },
    ]);
    expect(provider.consumeBodies).toHaveLength(0);

    const unownedProviderAccountId = `legacy-unowned-${crypto.randomUUID()}`;
    const unowned = await upsertCodexSubscriptionCredential(client.db, {
      accountId,
      workspaceId,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "legacy-token",
          refresh_token: "legacy-refresh",
          id_token: "legacy-id",
        }),
      ),
      chatgptAccountId: unownedProviderAccountId,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: null,
    });
    const unownedOverview = await api.request(`/v1/workspaces/${workspaceId}/codex/overview`, {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(unownedOverview.status).toBe(200);
    expect(((await unownedOverview.json()) as any).accounts[unowned.id]).toMatchObject({
      canRedeem: true,
      canResumeRedemption: true,
      redemptionAccess: {
        ownership: "current_human",
        canClaimUnownedViaReconnect: false,
      },
    });
    const claimed = await upsertCodexSubscriptionCredential(client.db, {
      accountId,
      workspaceId,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "claimed-token",
          refresh_token: "claimed-refresh",
          id_token: "claimed-id",
        }),
      ),
      chatgptAccountId: unownedProviderAccountId,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: `user:${OWNER_USER_ID}`,
    });
    expect(claimed).toMatchObject({ kind: "connected", id: unowned.id, isNew: false });
    const claimedOverview = await api.request(`/v1/workspaces/${workspaceId}/codex/overview`, {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(claimedOverview.status).toBe(200);
    expect(((await claimedOverview.json()) as any).accounts[unowned.id]).toMatchObject({
      canRedeem: true,
      redemptionAccess: {
        ownership: "current_human",
        canClaimUnownedViaReconnect: false,
      },
    });

    const unhealthy = await upsertCodexSubscriptionCredential(client.db, {
      accountId,
      workspaceId,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "token",
          refresh_token: "refresh",
          id_token: "id",
        }),
      ),
      chatgptAccountId: `unhealthy-${crypto.randomUUID()}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: `user:${OWNER_USER_ID}`,
    });
    await admin`
      update subscription_connections
      set status = 'error', last_error = 'injected unhealthy credential'
      where id = ${unhealthy.id}`;
    const unhealthyOverview = await api.request(`/v1/workspaces/${workspaceId}/codex/overview`, {
      headers: { cookie: OWNER_COOKIE },
    });
    expect(unhealthyOverview.status).toBe(200);
    expect(((await unhealthyOverview.json()) as any).accounts[unhealthy.id]).toMatchObject({
      canRedeem: false,
      canResumeRedemption: true,
    });

    const allocator = await api.request(
      `/v1/workspaces/${workspaceId}/codex/accounts/${connected.id}/allocator`,
      {
        method: "PATCH",
        headers: { cookie: OWNER_COOKIE, "content-type": "application/json" },
        body: JSON.stringify({ enabled: false, expectedVersion: 1 }),
      },
    );
    expect(allocator.status).toBe(200);
    expect(provider.consumeBodies).toHaveLength(0);

    const ownerPrepared = await prepare(api, workspaceId, connected.id, "credit-reset");
    expect(ownerPrepared.response.status).toBe(200);
    expect(ownerPrepared.response.headers.get("cache-control")).toBe("no-store");
    const redeemed = await api.request(
      `/v1/workspaces/${workspaceId}/codex/accounts/${connected.id}/reset-credits/redeem`,
      {
        method: "POST",
        headers: browserHeaders(),
        body: JSON.stringify({
          attemptId: ownerPrepared.attemptId,
          creditId: "credit-reset",
          confirmationToken: ownerPrepared.body.confirmationToken,
          confirmation: "REDEEM_USAGE_LIMIT_RESET",
        }),
      },
    );
    expect(redeemed.status).toBe(200);
    expect(redeemed.headers.get("cache-control")).toBe("no-store");
    expect((await redeemed.json()) as any).toMatchObject({
      status: "completed",
      outcome: "reset",
    });
    expect(provider.consumeBodies).toHaveLength(1);
    expect(
      (await listCodexAccountStatuses(client.db, workspaceId)).find(
        (account) => account.id === connected.id,
      )?.allocatorEnabled,
    ).toBe(false);

    const otherOverview = await api.request(`/v1/workspaces/${workspaceId}/codex/overview`, {
      headers: { cookie: OTHER_COOKIE },
    });
    expect(otherOverview.status).toBe(200);
    expect(((await otherOverview.json()) as any).accounts[connected.id]).toMatchObject({
      canRedeem: true,
      redemptionAccess: {
        ownership: "current_human",
        canClaimUnownedViaReconnect: false,
      },
    });
    const otherPrepared = await prepare(
      api,
      workspaceId,
      connected.id,
      "credit-reset",
      crypto.randomUUID(),
      browserHeaders(OTHER_COOKIE),
    );
    expect(otherPrepared.response.status).toBe(200);
    expect(provider.consumeBodies).toHaveLength(1);

    const [foreignAccount] = await admin<{ id: string }[]>`
      insert into managed_accounts (name) values (${`codex-quota-foreign-${RUN_ID}`}) returning id`;
    const [foreignWorkspace] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${foreignAccount!.id}, ${`codex-quota-foreign-${RUN_ID}`}) returning id`;
    await admin`insert into organization_memberships(account_id, subject_id, role, status, personal_workspace_id)
      values (${foreignAccount!.id}, ${`user:${OWNER_USER_ID}`}, 'owner', 'active', ${foreignWorkspace!.id})`;
    const foreignCredential = await upsertCodexSubscriptionCredential(client.db, {
      accountId: foreignAccount!.id,
      workspaceId: foreignWorkspace!.id,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "foreign",
          refresh_token: "foreign",
          id_token: "foreign",
        }),
      ),
      chatgptAccountId: `foreign-${RUN_ID}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: `user:${OWNER_USER_ID}`,
    });
    await admin`update organization_memberships set status = 'suspended'
      where account_id = ${foreignAccount!.id} and subject_id = ${`user:${OWNER_USER_ID}`}`;
    const providerCallsBeforeForeign = provider.calls;
    const foreignPrepared = await prepare(
      api,
      foreignWorkspace!.id,
      foreignCredential.id,
      "credit-reset",
    );
    expect([403, 404]).toContain(foreignPrepared.response.status);
    expect(provider.calls).toBe(providerCallsBeforeForeign);

    const keyResponse = await api.request(`/v1/workspaces/${workspaceId}/api-keys`, {
      method: "POST",
      headers: { cookie: OWNER_COOKIE, "content-type": "application/json" },
      body: JSON.stringify({
        name: "Codex quota product key",
        permissions: ["workspace:admin"],
      }),
    });
    expect(keyResponse.status).toBe(201);
    const productToken = ((await keyResponse.json()) as any).token as string;
    const productOverview = await api.request(`/v1/workspaces/${workspaceId}/codex/overview`, {
      headers: { authorization: `Bearer ${productToken}` },
    });
    expect(productOverview.status).toBe(200);
    const productAccount = ((await productOverview.json()) as any).accounts[connected.id];
    expect(productAccount).toMatchObject({
      canRedeem: false,
      canResumeRedemption: false,
      redemptionAccess: {
        ownership: "managed_human_unavailable",
        canClaimUnownedViaReconnect: false,
      },
    });
    expect(
      productAccount.resetCredits.credits.every(
        (credit: { actionable: boolean }) => !credit.actionable,
      ),
    ).toBe(true);
    const productKeyAttempt = await prepare(
      api,
      workspaceId,
      connected.id,
      "credit-reset",
      crypto.randomUUID(),
      { ...browserHeaders(), authorization: `Bearer ${productToken}` },
    );
    expect(productKeyAttempt.response.status).toBe(403);

    const delegated = await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId,
      workspaceId,
      subjectId: `user:${OWNER_USER_ID}`,
      permissions: ["workspace:admin"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const delegatedAttempt = await prepare(
      api,
      workspaceId,
      connected.id,
      "credit-reset",
      crypto.randomUUID(),
      { ...browserHeaders(), authorization: `Bearer ${delegated}` },
    );
    expect(delegatedAttempt.response.status).toBe(403);
    expect(provider.consumeBodies).toHaveLength(1);
  }, 60_000);

  test("overview returns every account from cache/error state when provider fetch ignores cancellation", async () => {
    if (!available) return;
    const access = await app().request("/v1/access/me", {
      headers: { cookie: OWNER_COOKIE },
    });
    const context = (await access.json()) as AccessContext;
    const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
    for (let index = 0; index < 5; index += 1) {
      await upsertCodexSubscriptionCredential(client.db, {
        accountId: context.defaultAccountId!,
        workspaceId: context.defaultWorkspaceId!,
        credentialEncrypted: encryptEnvironmentValue(
          key,
          JSON.stringify({ access_token: "token", refresh_token: "refresh", id_token: "id" }),
        ),
        chatgptAccountId: `aggregate-timeout-${index}-${crypto.randomUUID()}`,
        scopes: null,
        planType: "pro",
        isFedramp: false,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        lastRefreshAt: new Date(),
        connectedBySubjectId: `user:${OWNER_USER_ID}`,
      });
    }
    const accounts = await listCodexAccountStatuses(client.db, context.defaultWorkspaceId!);
    expect(accounts.length).toBeGreaterThan(4);
    const neverSettles = (() => new Promise<Response>(() => undefined)) as typeof fetch;
    const bounded = app({ codexFetch: neverSettles });
    const startedAt = Date.now();
    const response = await Promise.race([
      bounded.request(`/v1/workspaces/${context.defaultWorkspaceId}/codex/overview`, {
        headers: { cookie: OWNER_COOKIE },
      }),
      Bun.sleep(16_000).then(() => {
        throw new Error("Codex overview exceeded its aggregate route deadline");
      }),
    ]);
    expect(response.status).toBe(200);
    expect(Date.now() - startedAt).toBeLessThan(15_000);
    const body = (await response.json()) as any;
    expect(Object.keys(body.accounts).sort()).toEqual(accounts.map((account) => account.id).sort());
    for (const account of accounts) {
      // Core overview projects durable usage (possibly an empty cached row),
      // while reset-credit detail is bounded by the live provider deadline.
      expect(body.accounts[account.id].usage).toBeDefined();
      expect(body.accounts[account.id].resetCredits.error).toBeString();
      expect(
        body.accounts[account.id].resetCredits.credits.every(
          (credit: { actionable: boolean }) => !credit.actionable,
        ),
      ).toBe(true);
    }
  }, 25_000);

  test("missing/wrong content type, origin, fetch metadata, cookie, CSRF and explicit confirmation make zero provider calls", async () => {
    if (!available) return;
    const api = app();
    const access = await api.request("/v1/access/me", {
      headers: { cookie: OWNER_COOKIE },
    });
    const context = (await access.json()) as AccessContext;
    const workspaceId = context.defaultWorkspaceId!;
    const account = (await listCodexAccountStatuses(client.db, workspaceId)).find(
      (row) => row.status === "active" && row.allocatorEnabled,
    )!;
    const callsBefore = provider.calls;
    const missingOrigin = browserHeaders();
    delete missingOrigin.origin;
    const missingContentType = browserHeaders();
    delete missingContentType["content-type"];
    const missingFetchMetadata = browserHeaders();
    delete missingFetchMetadata["sec-fetch-site"];
    for (const headers of [
      missingContentType,
      { ...browserHeaders(), "content-type": "text/plain" },
      missingOrigin,
      { ...browserHeaders(), origin: "http://evil.test" },
      missingFetchMetadata,
      { ...browserHeaders(), "sec-fetch-site": "cross-site" },
      { ...browserHeaders(), cookie: "" },
    ]) {
      const result = await prepare(
        api,
        workspaceId,
        account.id,
        "credit-reset",
        crypto.randomUUID(),
        headers,
      );
      expect([401, 403]).toContain(result.response.status);
    }
    expect(provider.calls).toBe(callsBefore);

    const prepared = await prepare(api, workspaceId, account.id, "credit-reset");
    expect(prepared.response.status).toBe(200);
    const afterPrepare = provider.calls;
    for (const body of [
      {
        attemptId: prepared.attemptId,
        creditId: "credit-reset",
        confirmationToken: `${prepared.body.confirmationToken}x`,
        confirmation: "REDEEM_USAGE_LIMIT_RESET",
      },
      {
        attemptId: prepared.attemptId,
        creditId: "credit-reset",
        confirmationToken: prepared.body.confirmationToken,
        confirmation: "CONFIRM",
      },
    ]) {
      const response = await api.request(
        `/v1/workspaces/${workspaceId}/codex/accounts/${account.id}/reset-credits/redeem`,
        {
          method: "POST",
          headers: browserHeaders(),
          body: JSON.stringify(body),
        },
      );
      expect([400, 403]).toContain(response.status);
    }
    expect(provider.calls).toBe(afterPrepare);

    const unavailable = await prepare(api, workspaceId, account.id, "missing-credit");
    expect(unavailable.response.status).toBe(200);
    const consumeBeforeUnavailable = provider.consumeBodies.length;
    const unavailableResponse = await api.request(
      `/v1/workspaces/${workspaceId}/codex/accounts/${account.id}/reset-credits/redeem`,
      {
        method: "POST",
        headers: browserHeaders(),
        body: JSON.stringify({
          attemptId: unavailable.attemptId,
          creditId: "missing-credit",
          confirmationToken: unavailable.body.confirmationToken,
          confirmation: "REDEEM_USAGE_LIMIT_RESET",
        }),
      },
    );
    expect(unavailableResponse.status).toBe(409);
    expect((await unavailableResponse.json()) as any).toMatchObject({
      status: "not_actionable",
      retryable: false,
    });
    expect(provider.consumeBodies).toHaveLength(consumeBeforeUnavailable);
  });

  test("a lost completed HTTP response replays its durable outcome without another consume", async () => {
    if (!available) return;
    let providerCompleted = false;
    let postCompletionReadbacks = 0;
    const completionFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (
        providerCompleted &&
        (url.endsWith("/wham/usage") || url.endsWith("/wham/rate-limit-reset-credits"))
      ) {
        postCompletionReadbacks += 1;
        return await new Promise<Response>(() => undefined);
      }
      const response = await provider.fetch(input, init);
      if (url.endsWith("/wham/rate-limit-reset-credits/consume")) providerCompleted = true;
      return response;
    }) as typeof fetch;
    const api = app({ codexFetch: completionFetch });
    const access = await api.request("/v1/access/me", {
      headers: { cookie: OWNER_COOKIE },
    });
    const context = (await access.json()) as AccessContext;
    const workspaceId = context.defaultWorkspaceId!;
    const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
    const account = await upsertCodexSubscriptionCredential(client.db, {
      accountId: context.defaultAccountId!,
      workspaceId,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "token",
          refresh_token: "refresh",
          id_token: "id",
        }),
      ),
      chatgptAccountId: `completed-replay-${crypto.randomUUID()}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: `user:${OWNER_USER_ID}`,
    });
    const attemptId = crypto.randomUUID();
    const prepared = await prepare(api, workspaceId, account.id, "credit-reset", attemptId);
    expect(prepared.response.status).toBe(200);
    const consumeBefore = provider.consumeBodies.length;
    const first = await api.request(
      `/v1/workspaces/${workspaceId}/codex/accounts/${account.id}/reset-credits/redeem`,
      {
        method: "POST",
        headers: browserHeaders(),
        body: JSON.stringify({
          attemptId,
          creditId: "credit-reset",
          confirmationToken: prepared.body.confirmationToken,
          confirmation: "REDEEM_USAGE_LIMIT_RESET",
        }),
      },
    );
    expect(first.status).toBe(200);
    expect((await first.json()) as any).toMatchObject({
      status: "completed",
      outcome: "reset",
      overview: null,
    });
    expect(postCompletionReadbacks).toBe(0);
    // Treat the successful response as lost. A reload obtains a fresh
    // session-bound confirmation for the same logical attempt. Even a later
    // token-health transition cannot erase durable completion or require a
    // provider overview readback.
    await admin`
      update subscription_connections
      set status = 'needs_relogin', last_error = 'injected after durable completion'
      where id = ${account.id}`;
    const replayPreparation = await prepare(
      api,
      workspaceId,
      account.id,
      "credit-reset",
      attemptId,
    );
    expect(replayPreparation.body.resumable).toBe(true);
    const replay = await api.request(
      `/v1/workspaces/${workspaceId}/codex/accounts/${account.id}/reset-credits/redeem`,
      {
        method: "POST",
        headers: browserHeaders(),
        body: JSON.stringify({
          attemptId,
          creditId: "credit-reset",
          confirmationToken: replayPreparation.body.confirmationToken,
          confirmation: "REDEEM_USAGE_LIMIT_RESET",
        }),
      },
    );
    expect(replay.status).toBe(200);
    expect((await replay.json()) as any).toMatchObject({
      status: "completed",
      outcome: "reset",
      overview: null,
    });
    expect(provider.consumeBodies).toHaveLength(consumeBefore + 1);
    expect(postCompletionReadbacks).toBe(0);
  }, 60_000);

  test("DB-time confirmation expiry after preflight prevents the provider send", async () => {
    if (!available) return;
    const access = await app().request("/v1/access/me", {
      headers: { cookie: OWNER_COOKIE },
    });
    const context = (await access.json()) as AccessContext;
    const workspaceId = context.defaultWorkspaceId!;
    const externalId = `expiry-fence-${crypto.randomUUID()}`;
    const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
    const account = await upsertCodexSubscriptionCredential(client.db, {
      accountId: context.defaultAccountId!,
      workspaceId,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({
          access_token: "token",
          refresh_token: "refresh",
          id_token: "id",
        }),
      ),
      chatgptAccountId: externalId,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: `user:${OWNER_USER_ID}`,
    });
    let signalPreflightStarted!: () => void;
    let releasePreflight!: () => void;
    const preflightStarted = new Promise<void>((resolve) => {
      signalPreflightStarted = resolve;
    });
    const preflightGate = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    const gatedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const providerAccount = new Headers(init?.headers).get("chatgpt-account-id");
      if (providerAccount === externalId && url.endsWith("/wham/rate-limit-reset-credits")) {
        signalPreflightStarted();
        await preflightGate;
      }
      return await provider.fetch(input, init);
    }) as typeof fetch;
    const api = app({ codexFetch: gatedFetch });
    const prepared = await prepare(api, workspaceId, account.id, "credit-reset");
    expect(prepared.response.status).toBe(200);
    const consumesBefore = provider.consumeBodies.length;
    const redeeming = api.request(
      `/v1/workspaces/${workspaceId}/codex/accounts/${account.id}/reset-credits/redeem`,
      {
        method: "POST",
        headers: browserHeaders(),
        body: JSON.stringify({
          attemptId: prepared.attemptId,
          creditId: "credit-reset",
          confirmationToken: prepared.body.confirmationToken,
          confirmation: "REDEEM_USAGE_LIMIT_RESET",
        }),
      },
    );
    await Promise.race([
      preflightStarted,
      Bun.sleep(5_000).then(() => {
        throw new Error("redemption preflight did not reach the test barrier");
      }),
    ]);
    await admin`
      update codex_reset_redemption_attempts
      set confirmation_expires_at = now() - interval '1 second'
      where id = ${prepared.attemptId}`;
    releasePreflight();
    const response = await redeeming;
    expect(response.status).toBe(403);
    expect((await response.json()) as any).toMatchObject({
      status: "confirmation_expired",
      retryable: true,
    });
    expect(provider.consumeBodies).toHaveLength(consumesBefore);
    const [remaining] = await admin<{ count: number }[]>`
      select count(*)::int as count
      from codex_reset_redemption_attempts
      where id = ${prepared.attemptId}`;
    expect(remaining?.count).toBe(0);
  }, 30_000);

  test.each([false, true])(
    "timeout ambiguity survives browser recovery or is fenced by graceful disconnect (disconnect=%s)",
    async (disconnect) => {
      if (!available) return;
      provider.ambiguousFailures = 0;
      const api = app();
      const access = await api.request("/v1/access/me", {
        headers: { cookie: OWNER_COOKIE },
      });
      const context = (await access.json()) as AccessContext;
      const workspaceId = context.defaultWorkspaceId!;
      const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
      const account = await upsertCodexSubscriptionCredential(client.db, {
        accountId: context.defaultAccountId!,
        workspaceId,
        credentialEncrypted: encryptEnvironmentValue(
          key,
          JSON.stringify({
            access_token: "token",
            refresh_token: "refresh",
            id_token: "id",
          }),
        ),
        chatgptAccountId: `session-rotation-${crypto.randomUUID()}`,
        scopes: null,
        planType: "pro",
        isFedramp: false,
        expiresAt: new Date(Date.now() + 60 * 60_000),
        lastRefreshAt: new Date(),
        connectedBySubjectId: `user:${OWNER_USER_ID}`,
      });
      const attemptId = crypto.randomUUID();
      const firstPreparation = await prepare(
        api,
        workspaceId,
        account.id,
        "credit-ambiguous",
        attemptId,
      );
      const redeem = (confirmationToken: string, headers = browserHeaders()) =>
        api.request(
          `/v1/workspaces/${workspaceId}/codex/accounts/${account.id}/reset-credits/redeem`,
          {
            method: "POST",
            headers,
            body: JSON.stringify({
              attemptId,
              creditId: "credit-ambiguous",
              confirmationToken,
              confirmation: "REDEEM_USAGE_LIMIT_RESET",
            }),
          },
        );
      const first = await redeem(firstPreparation.body.confirmationToken);
      expect(first.status).toBe(503);
      expect((await first.json()) as any).toMatchObject({
        status: "ambiguous",
        retryable: true,
      });

      if (disconnect) {
        const consumedBeforeDisconnect = provider.consumeBodies.length;
        const disconnectOne = await api.request(
          `/v1/workspaces/${workspaceId}/codex/accounts/${account.id}`,
          { method: "DELETE", headers: { cookie: OWNER_COOKIE } },
        );
        expect(disconnectOne.status).toBe(200);
        const disconnectAll = await api.request(`/v1/workspaces/${workspaceId}/codex`, {
          method: "DELETE",
          headers: { cookie: OWNER_COOKIE },
        });
        expect(disconnectAll.status).toBe(200);
        const refused = await redeem(firstPreparation.body.confirmationToken);
        expect(refused.status).toBeGreaterThanOrEqual(400);
        expect(provider.consumeBodies).toHaveLength(consumedBeforeDisconnect);
        const [durable] = await admin`
        select status from codex_reset_redemption_attempts where id = ${attemptId}`;
        expect(durable!.status).toBe("provider_started");
        return;
      }

      // A second authenticated browser session for the same owning human has no
      // local/sessionStorage hint. The owner-scoped overview is the discovery
      // authority and returns the exact durable attempt id without provider keys.
      const rotatedOverview = await api.request(`/v1/workspaces/${workspaceId}/codex/overview`, {
        headers: { cookie: ROTATED_OWNER_COOKIE },
      });
      expect(rotatedOverview.status).toBe(200);
      const rotatedBody = (await rotatedOverview.json()) as any;
      expect(rotatedBody.accounts[account.id].redemptions).toContainEqual(
        expect.objectContaining({
          attemptId,
          creditId: "credit-ambiguous",
          status: "provider_started",
          outcome: null,
        }),
      );

      // The rotated session asks for a fresh five-minute confirmation and adopts
      // the same logical attempt. Durable provider_started state skips a new
      // availability preflight and reuses the one server key.
      const resumedPreparation = await prepare(
        api,
        workspaceId,
        account.id,
        "credit-ambiguous",
        attemptId,
        browserHeaders(ROTATED_OWNER_COOKIE),
      );
      expect(resumedPreparation.body.resumable).toBe(true);
      expect(resumedPreparation.body.recoveryStatus).toBe("provider_started");
      const second = await redeem(
        resumedPreparation.body.confirmationToken,
        browserHeaders(ROTATED_OWNER_COOKIE),
      );
      expect(second.status).toBe(200);
      expect((await second.json()) as any).toMatchObject({
        status: "completed",
        outcome: "alreadyRedeemed",
        overview: null,
      });
      const bodies = provider.consumeBodies.filter((body) => body.credit_id === "credit-ambiguous");
      expect(bodies).toHaveLength(2);
      expect(new Set(bodies.map((body) => body.redeem_request_id)).size).toBe(1);
    },
    60_000,
  );

  test("an agent acting as the owner redeems as them in one call, however late the person approved it", async () => {
    if (!available) return;
    const api = app();
    const access = await api.request("/v1/access/me", { headers: { cookie: OWNER_COOKIE } });
    const context = (await access.json()) as AccessContext;
    const workspaceId = context.defaultWorkspaceId!;
    const accountId = context.defaultAccountId!;
    const key = Buffer.from(settings.environmentsEncryptionKey!, "base64");
    const connected = await upsertCodexSubscriptionCredential(client.db, {
      accountId,
      workspaceId,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({ access_token: "token", refresh_token: "refresh", id_token: "id" }),
      ),
      chatgptAccountId: `agent-${crypto.randomUUID()}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
      connectedBySubjectId: `user:${OWNER_USER_ID}`,
    });
    // Exactly what organization-mcp dispatches for a signed-in person: no
    // cookie, no bearer, no browser headers, and a stamped person proof.
    const agentRequest = (
      action: "prepare" | "redeem",
      body: unknown,
      permissions: string[] = ["connections:write", "workspace:read"],
    ) => {
      const payload = JSON.stringify(body);
      const request = new Request(
        `${PUBLIC_ORIGIN}/v1/workspaces/${workspaceId}/codex/accounts/${connected.id}/reset-credits/${action}`,
        {
          method: "POST",
          headers: {
            accept: "application/json",
            "content-type": "application/json",
            "content-length": String(Buffer.byteLength(payload)),
          },
          body: payload,
        },
      );
      stampDelegatedHumanAuthorization(request, {
        organizationId: accountId,
        subjectId: `user:${OWNER_USER_ID}`,
        permissions: permissions as never,
        workspaceScope: { kind: "all" },
      });
      return api.fetch(request);
    };

    const consumedBefore = provider.consumeBodies.length;
    // The connection's access bounds the one-call redeem too.
    const unauthorized = await agentRequest(
      "redeem",
      { attemptId: crypto.randomUUID(), creditId: "credit-reset" },
      ["workspace:read"],
    );
    expect(unauthorized.status).toBe(403);
    expect(provider.consumeBodies.length).toBe(consumedBefore);

    // A chat's approval card can wait any time: the redeem it approves needs
    // no earlier step, and a token an older agent still sends from a prepare
    // long ago (here twenty minutes) is ignored rather than failing as expired.
    const attemptId = crypto.randomUUID();
    const staleToken = await signCodexRedemptionConfirmation(settings.betterAuthSecret!, {
      version: 1,
      attemptId,
      workspaceId,
      credentialId: connected.id,
      creditId: "credit-reset",
      subjectId: `user:${OWNER_USER_ID}`,
      browserSessionHash: "stale",
      expiresAt: Math.floor(Date.now() / 1000) - 15 * 60,
    });
    const redeemed = await agentRequest("redeem", {
      attemptId,
      creditId: "credit-reset",
      confirmationToken: staleToken,
      confirmation: "REDEEM_USAGE_LIMIT_RESET",
    });
    expect(redeemed.status).toBe(200);
    expect(await redeemed.json()).toMatchObject({ status: "completed", outcome: "reset" });
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);

    // Calling again with the same attemptId (an unknown outcome, or a retried
    // call) replays the durable outcome without another provider redemption.
    const replayed = await agentRequest("redeem", { attemptId, creditId: "credit-reset" });
    expect(replayed.status).toBe(200);
    expect(await replayed.json()).toMatchObject({ status: "completed", outcome: "reset" });
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);

    // The person's own browser still needs its prepared, session-bound token.
    const tokenless = await api.request(
      `/v1/workspaces/${workspaceId}/codex/accounts/${connected.id}/reset-credits/redeem`,
      {
        method: "POST",
        headers: browserHeaders(),
        body: JSON.stringify({
          attemptId: crypto.randomUUID(),
          creditId: "credit-reset",
          confirmation: "REDEEM_USAGE_LIMIT_RESET",
        }),
      },
    );
    expect(tokenless.status).toBe(400);
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);

    // The connection's access still bounds it: no connections:write, no redemption.
    const refused = await agentRequest(
      "prepare",
      { attemptId: crypto.randomUUID(), creditId: "credit-reset" },
      ["workspace:read"],
    );
    expect(refused.status).toBe(403);
    // A plain bearer token (not an agent acting as a person) is still refused.
    const bearer = await api.request(
      `/v1/workspaces/${workspaceId}/codex/accounts/${connected.id}/reset-credits/prepare`,
      {
        method: "POST",
        headers: { ...browserHeaders(), authorization: "Bearer not-a-person" },
        body: JSON.stringify({ attemptId: crypto.randomUUID(), creditId: "credit-reset" }),
      },
    );
    expect(bearer.status).toBe(403);
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);
  }, 60_000);
});

describe("Codex reset credits and overview on the shared core (M3 PR 2c)", () => {
  test("a browser organization administrator redeems a workspace-managed core connection through its alias; bearers and strangers are refused", async () => {
    if (!available) return;
    const api = app();
    const access = await api.request("/v1/access/me", { headers: { cookie: OWNER_COOKIE } });
    const accountId = ((await access.json()) as AccessContext).defaultAccountId!;
    const workspaceId = crypto.randomUUID();
    await admin`
      insert into workspaces (id, account_id, name)
      values (${workspaceId}, ${accountId}, ${`core-reset-${workspaceId}`})`;
    await admin`
      insert into workspace_memberships (
        account_id, workspace_id, subject_id, subject_label, role, permissions
      ) values (
        ${accountId}, ${workspaceId}, ${`user:${OWNER_USER_ID}`}, 'Core owner', 'member',
        ${admin.json(["workspace:read", "connections:write"])}
      )`;
    const [connection] = await admin<{ id: string }[]>`
      insert into subscription_connections (
        account_id, provider, kind, credential_encrypted, ownership, scope_kind,
        provider_account_id, plan_type, provider_state, expires_at, managed_by_workspace_id, label,
        allow_personal_workspaces
      ) values (
        ${accountId}::uuid, 'codex', 'subscription', ${encryptedCodexTokens("core-token", "core-refresh")},
        'shared', 'workspaces', ${`core-${crypto.randomUUID()}`}, 'pro', '{}'::jsonb,
        ${new Date(Date.now() + 60 * 60_000).toISOString()}::timestamptz, ${workspaceId}::uuid, 'Core',
        false
      ) returning id::text as id`;
    const connectionId = connection!.id;
    await admin`
      insert into subscription_connection_workspaces (account_id, connection_id, workspace_id)
      values (${accountId}::uuid, ${connectionId}::uuid, ${workspaceId}::uuid)`;
    await admin`
      insert into subscription_settings (
        account_id, rotation, providers, cross_provider_failover, fallback_order,
        personal_connections_allowed, personal_fallback_allowed
      )
      select ${accountId}::uuid, ${admin.json({ codex: { mode: "spread" } })}::jsonb,
        '{}'::jsonb, false, '{}'::jsonb, false, false
      where not exists (
        select 1 from subscription_settings
        where account_id = ${accountId}::uuid and workspace_id is null
      )`;
    const alias = crypto.randomUUID();
    await admin`
      insert into subscription_connection_aliases (account_id, provider, alias_connection_id, connection_id)
      values (${accountId}::uuid, 'codex', ${alias}::uuid, ${connectionId}::uuid)`;
    const consumedBefore = provider.consumeBodies.length;
    // Through the legacy alias: prepare, then redeem, then replay.
    const prepared = await prepare(api, workspaceId, alias, "credit-reset");
    expect(prepared.response.status).toBe(200);
    const redeem = (attemptId: string, confirmationToken: string, headers = browserHeaders()) =>
      api.request(`/v1/workspaces/${workspaceId}/codex/accounts/${alias}/reset-credits/redeem`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          attemptId,
          creditId: "credit-reset",
          confirmationToken,
          confirmation: "REDEEM_USAGE_LIMIT_RESET",
        }),
      });
    const redeemed = await redeem(prepared.attemptId, prepared.body.confirmationToken);
    expect(redeemed.status).toBe(200);
    expect((await redeemed.json()) as any).toMatchObject({
      status: "completed",
      outcome: "reset",
    });
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);
    const [attempt] = await admin<{ credential_id: string; upstream: string }[]>`
      select credential_id::text as credential_id, upstream_idempotency_key::text as upstream
      from codex_reset_redemption_attempts where id = ${prepared.attemptId}::uuid`;
    // The ledger holds the canonical core id; the provider saw its one key.
    expect(attempt!.credential_id).toBe(connectionId);
    expect(provider.consumeBodies.at(-1)!.redeem_request_id).toBe(attempt!.upstream);
    // Single use: a lost response replays the durable outcome, no second consume.
    const replay = await redeem(prepared.attemptId, prepared.body.confirmationToken);
    expect((await replay.json()) as any).toMatchObject({ status: "completed", outcome: "reset" });
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);
    // The canonical id reaches the same connection.
    expect(
      (await prepare(api, workspaceId, connectionId, "credit-ambiguous")).response.status,
    ).toBe(200);

    // A bearer and another organization's administrator are refused before
    // any provider call.
    const bearer = await api.request(
      `/v1/workspaces/${workspaceId}/codex/accounts/${alias}/reset-credits/prepare`,
      {
        method: "POST",
        headers: { ...browserHeaders(), authorization: "Bearer not-a-person" },
        body: JSON.stringify({ attemptId: crypto.randomUUID(), creditId: "credit-reset" }),
      },
    );
    expect(bearer.status).toBe(403);
    const stranger = await prepare(
      api,
      workspaceId,
      alias,
      "credit-reset",
      undefined,
      browserHeaders(OTHER_COOKIE),
    );
    expect(stranger.response.status).toBeGreaterThanOrEqual(403);
    const agentPayload = JSON.stringify({
      attemptId: crypto.randomUUID(),
      creditId: "credit-reset",
    });
    const agentRequest = new Request(
      `${PUBLIC_ORIGIN}/v1/workspaces/${workspaceId}/codex/accounts/${alias}/reset-credits/prepare`,
      {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "content-length": String(Buffer.byteLength(agentPayload)),
        },
        body: agentPayload,
      },
    );
    stampDelegatedHumanAuthorization(agentRequest, {
      organizationId: accountId,
      subjectId: `user:${OWNER_USER_ID}`,
      permissions: ["connections:write", "workspace:read"] as never,
      workspaceScope: { kind: "all" },
    });
    // An agent acting as the person prepares as them on the core too.
    const agentResponse = await api.fetch(agentRequest);
    expect(agentResponse.status).toBe(200);
    expect(((await agentResponse.json()) as any).confirmationToken).toEqual(expect.any(String));
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);

    // The overview serves the core pool with redemption authority for the browser human.
    const overview = await api.request(`/v1/workspaces/${workspaceId}/codex/overview`, {
      headers: browserHeaders(),
    });
    expect(overview.status).toBe(200);
    const body = (await overview.json()) as any;
    expect(Object.keys(body.accounts)).toEqual([connectionId]);
    expect(body.accounts[connectionId]).toMatchObject({
      canRedeem: true,
      canResumeRedemption: true,
      redemptionAccess: { ownership: "current_human" },
      usage: { source: "provider" },
      resetCredits: { source: "provider", detailState: "detailed" },
    });
    expect(body.accounts[connectionId].redemptions).toEqual([
      expect.objectContaining({
        attemptId: prepared.attemptId,
        status: "completed",
        outcome: "reset",
      }),
    ]);
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);
  });

  test("an organization administrator redeems an organization account that serves no workspace from the organization page, as can an agent acting as them; bearers and strangers are refused", async () => {
    if (!available) return;
    const api = app();
    const access = await api.request("/v1/access/me", { headers: { cookie: OWNER_COOKIE } });
    const organizationId = ((await access.json()) as AccessContext).defaultAccountId!;
    const connection = await upsertOrganizationCodexSubscriptionCredential(client.db, {
      organizationId,
      actorSubjectId: `user:${OWNER_USER_ID}`,
      credentialEncrypted: encryptedCodexTokens("org-reset-token", "org-reset-refresh"),
      chatgptAccountId: `org-reset-${crypto.randomUUID()}`,
      scopes: null,
      planType: "pro",
      isFedramp: false,
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastRefreshAt: new Date(),
    });
    // Available in no workspace: no workspace pool can reach it.
    await admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${organizationId}, true),
        set_config('opengeni.subject_id', ${`user:${OWNER_USER_ID}`}, true)`;
      await tx`update subscription_connections set scope_kind = 'workspaces'
        where id = ${connection.id}`;
    });
    const base = `/v1/organizations/${organizationId}/codex/accounts/${connection.id}`;
    const orgPrepare = (
      creditId: string,
      attemptId = crypto.randomUUID(),
      headers = browserHeaders(),
    ) =>
      api.request(`${base}/reset-credits/prepare`, {
        method: "POST",
        headers,
        body: JSON.stringify({ attemptId, creditId }),
      });
    const orgRedeem = (attemptId: string, confirmationToken: string) =>
      api.request(`${base}/reset-credits/redeem`, {
        method: "POST",
        headers: browserHeaders(),
        body: JSON.stringify({
          attemptId,
          creditId: "credit-reset",
          confirmationToken,
          confirmation: "REDEEM_USAGE_LIMIT_RESET",
        }),
      });
    const consumedBefore = provider.consumeBodies.length;
    // The account's page shows its resets with redemption authority.
    const overview = await api.request(`${base}/overview`, { headers: browserHeaders() });
    expect(overview.status).toBe(200);
    const before = (await overview.json()) as any;
    expect(before).toMatchObject({
      accountId: connection.id,
      canRedeem: true,
      canResumeRedemption: true,
      redemptionAccess: { ownership: "current_human" },
      resetCredits: { source: "provider", detailState: "detailed", availableCount: 2 },
    });
    expect(
      before.resetCredits.credits.filter((credit: any) => credit.actionable).map((c: any) => c.id),
    ).toEqual(["credit-reset", "credit-ambiguous"]);

    const attemptId = crypto.randomUUID();
    const prepared = await orgPrepare("credit-reset", attemptId);
    expect(prepared.status).toBe(200);
    const { confirmationToken } = (await prepared.json()) as any;
    const redeemed = await orgRedeem(attemptId, confirmationToken);
    expect(redeemed.status).toBe(200);
    expect((await redeemed.json()) as any).toMatchObject({
      status: "completed",
      outcome: "reset",
    });
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);
    const [attempt] = await admin<
      { credential_id: string; account_id: string; upstream: string }[]
    >`select credential_id::text as credential_id, account_id::text as account_id,
        upstream_idempotency_key::text as upstream
      from codex_reset_redemption_attempts where id = ${attemptId}::uuid`;
    expect(attempt).toMatchObject({ credential_id: connection.id, account_id: organizationId });
    expect(provider.consumeBodies.at(-1)!.redeem_request_id).toBe(attempt!.upstream);
    // Single use: a lost response replays the durable outcome.
    const replay = await orgRedeem(attemptId, confirmationToken);
    expect((await replay.json()) as any).toMatchObject({ status: "completed", outcome: "reset" });
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);
    const after = (await (
      await api.request(`${base}/overview`, { headers: browserHeaders() })
    ).json()) as any;
    expect(after.redemptions).toEqual([
      expect.objectContaining({ attemptId, status: "completed", outcome: "reset" }),
    ]);

    // Refused before any provider call: a bearer, a stranger and an agent
    // acting as the administrator (who may still read the resets).
    const bearer = await orgPrepare("credit-ambiguous", crypto.randomUUID(), {
      ...browserHeaders(),
      authorization: "Bearer not-a-person",
    });
    expect(bearer.status).toBe(403);
    const stranger = await orgPrepare(
      "credit-ambiguous",
      crypto.randomUUID(),
      browserHeaders(OTHER_COOKIE),
    );
    expect(stranger.status).toBeGreaterThanOrEqual(403);
    const agent = (path: string, method: "GET" | "POST") => {
      const payload =
        method === "POST"
          ? JSON.stringify({ attemptId: crypto.randomUUID(), creditId: "credit-ambiguous" })
          : undefined;
      const request = new Request(`${PUBLIC_ORIGIN}${base}${path}`, {
        method,
        headers: {
          accept: "application/json",
          ...(payload
            ? {
                "content-type": "application/json",
                "content-length": String(Buffer.byteLength(payload)),
              }
            : {}),
        },
        ...(payload ? { body: payload } : {}),
      });
      stampDelegatedHumanAuthorization(request, {
        organizationId,
        subjectId: `user:${OWNER_USER_ID}`,
        permissions: ["account:read", "account:admin"] as never,
        workspaceScope: { kind: "all" },
      });
      return api.fetch(request);
    };
    // An agent acting as the administrator prepares and reads as them.
    const agentPrepare = await agent("/reset-credits/prepare", "POST");
    expect(agentPrepare.status).toBe(200);
    expect(((await agentPrepare.json()) as any).confirmationToken).toEqual(expect.any(String));
    const agentRead = await agent("/overview", "GET");
    expect(agentRead.status).toBe(200);
    expect((await agentRead.json()) as any).toMatchObject({
      redemptionAccess: { ownership: "current_human" },
      resetCredits: { availableCount: 2 },
    });
    expect(provider.consumeBodies.length).toBe(consumedBefore + 1);
    // It redeems another reset from the organization page in one call, with
    // no token. The fake fails this credit's first consume as ambiguous
    // (ambiguousFailures++ === 0); 1 makes it answer at once whatever ran before.
    provider.ambiguousFailures = 1;
    const agentRedeem = await agent("/reset-credits/redeem", "POST");
    expect(agentRedeem.status).toBe(200);
    expect((await agentRedeem.json()) as any).toMatchObject({ status: "completed" });
    expect(provider.consumeBodies.length).toBe(consumedBefore + 2);

    // A workspace-managed account is not reachable through the organization route.
    const missing = await api.request(
      `/v1/organizations/${organizationId}/codex/accounts/${crypto.randomUUID()}/overview`,
      { headers: browserHeaders() },
    );
    expect(missing.status).toBe(404);
  });
});
