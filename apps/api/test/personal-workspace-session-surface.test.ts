import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type {
  AccessContext,
  SessionAuthorizationOperation,
  SessionAuthorizationPort,
} from "@opengeni/contracts";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  acceptOrganizationInvitation,
  appendSessionEvents,
  completeSelfServiceOrganizationSetup,
  createApiKey,
  createOrganizationApiKey,
  revokeOrganizationApiKey,
  ensureExternalIdentity,
  getExternalLinkTurnAuthorization,
  getWorkspaceGrant,
  createDb,
  createOrganizationInvitation,
  createSession,
  ensureManagedAccessForUserWithOrganizationMemberships,
  listSessionsForSubject,
  managedPersonalWorkspacePermissions,
  namedSubjectHasLiveWorkspaceAuthority,
  rlsSubjectIdOrEmpty,
  NewSessionDraftAccessError,
  saveNewSessionDraftInTransaction,
  SessionListAccessError,
  SessionPinAccessError,
  setSessionAttention,
  setSessionPin,
  submitHumanPromptInTransaction,
  subjectHasLiveWorkspaceAuthorityInScope,
  transitionSessionVisibility,
  updateOrganizationPrivateSessionSettings,
  withRlsContext,
  withWorkspaceSubjectRls,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { registerApiKeyRoutes } from "../src/routes/api-keys";
import { registerSessionRoutes } from "../src/routes/sessions";
import { registerWorkspaceRoutes } from "../src/routes/workspaces";
import { registerExternalIdentityLinkRoutes } from "../src/routes/external-identity-links";
import { registerConnectRoutes } from "../src/routes/connect";

import { missingPermissionMessage, requireConnectOwnerAuthority } from "@opengeni/core";
import { sha256Hex } from "@opengeni/contracts/values";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const delegationSecret = `personal-ws-session-surface-${crypto.randomUUID()}`;

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

type ManagedHuman = {
  userId: string;
  subjectId: string;
  accountId: string;
  cookie: string;
  legacyWorkspaceId: string;
  personalWorkspaceId: string;
  app: Hono;
};

const authSessionBySessionCookie = new Map<
  string,
  { authSessionId: string; userId: string; email: string }
>();

function buildApp(
  sessionAuthorization?: SessionAuthorizationPort,
  full = false,
  settingsOverrides: Parameters<typeof testSettings>[0] = {},
): Hono {
  if (!client) throw new Error("test database unavailable");
  const noop = async () => undefined;
  const hono = new Hono();
  const deps = {
    db: client.db,
    bus: new MemoryEventBus(),
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret,
      sandboxBackend: "none",
      integrationsEnabled: true,
      integrationsStateSecret: "native-connect-test-state",
      environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
      ...settingsOverrides,
    }),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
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
          const cookie = headers.get("cookie") ?? "";
          const record = authSessionBySessionCookie.get(cookie);
          // Better Auth always returns the envelope; only `response` is null
          // when no session was verified. Mirror that so the unauthenticated
          // path exercises the real branch instead of throwing.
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
    ...(sessionAuthorization ? { sessionAuthorization } : {}),
  } as unknown as ApiRouteDeps;
  if (full) return createApp(deps);
  registerWorkspaceRoutes(hono, deps);
  registerSessionRoutes(hono, deps);
  registerApiKeyRoutes(hono, deps);
  registerExternalIdentityLinkRoutes(hono, deps);
  registerConnectRoutes(hono, deps);

  return hono;
}

type AuthHuman = { userId: string; subjectId: string; email: string; cookie: string; app: Hono };

/**
 * Create one real Better Auth login — an `auth_users`/`auth_identities`/
 * `auth_sessions` triple plus the canonical human identity binding — WITHOUT
 * yet resolving an access context. Splitting this out lets an invited human be
 * placed into an existing organization by the real 0263 lifecycle before their
 * first request, so they end up as a genuine same-organization co-member rather
 * than the owner of a freshly bootstrapped account of their own.
 */
async function createAuthHuman(bootstrapOwnOrganization = true): Promise<AuthHuman> {
  if (!client || !shared) throw new Error("test database unavailable");
  const userId = `pw-session-${crypto.randomUUID()}`;
  const email = `${userId}@example.test`;
  const authSessionId = `session-${crypto.randomUUID()}`;
  const cookie = `session=${authSessionId}`;

  await shared.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, 'Managed human', ${email}, true)`;
  await shared.admin`
    insert into auth_identities (id, user_id, provider_id, account_id)
    values (${crypto.randomUUID()}, ${userId}, 'credential', ${userId})`;
  // Before 0348 the managed-cookie access resolver materialised an
  // organization implicitly on the first `/v1/access/me`. The post-sign-in
  // onboarding gate replaces that, so an owner fixture now states the premise
  // explicitly. A co-member must NOT bootstrap one: they join the inviting
  // organization through the real 0263 lifecycle instead.
  if (bootstrapOwnOrganization) {
    await ensureManagedAccessForUserWithOrganizationMemberships(client.db, {
      userId,
      email,
      name: "Managed human",
      emailVerified: true,
    });
  }
  const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
  await shared.admin`
    insert into auth_sessions (
      id, user_id, token, expires_at, identity_id, identity_revision, auth_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '1 hour',
      ${identity.identityId}, ${identity.identityRevision}, ${identity.authRevision}
    )`;
  authSessionBySessionCookie.set(cookie, { authSessionId, userId, email });
  return { userId, subjectId: `user:${userId}`, email, cookie, app: buildApp() };
}

/**
 * Resolve the human's access context through the real managed provisioning
 * lifecycle. Their personal workspace has only the owner's own
 * `workspace_memberships` row (migration 1231), which the runtime never counts
 * as membership: access comes from the organization membership's pointer.
 */
async function resolveManagedHuman(
  auth: AuthHuman,
  expectedAccountId?: string,
): Promise<ManagedHuman> {
  if (!shared) throw new Error("test database unavailable");
  const { app, cookie, userId } = auth;
  const accessResponse = await app.request("http://x/v1/access/me", { headers: { cookie } });
  if (accessResponse.status !== 200) {
    throw new Error(`managed provisioning failed: ${accessResponse.status}`);
  }
  const access = (await accessResponse.json()) as AccessContext;
  const accountId = expectedAccountId ?? access.defaultAccountId!;
  // Read the pointer from the membership row itself rather than inferring it
  // from grant ordering: an invited co-member has no legacy Better Auth
  // workspace at all, so "the grant that is not the default" does not identify
  // it. The membership's own `personal_workspace_id` is the stated authority.
  const [membership] = await shared.admin<Array<{ personalWorkspaceId: string }>>`
    select personal_workspace_id as "personalWorkspaceId"
    from organization_memberships
    where account_id = ${accountId} and subject_id = ${auth.subjectId} and status = 'active'`;
  if (!membership) throw new Error("managed human has no active organization membership");

  return {
    userId,
    subjectId: access.subjectId!,
    accountId,
    cookie,
    legacyWorkspaceId: access.defaultWorkspaceId ?? "",
    personalWorkspaceId: membership.personalWorkspaceId,
    app,
  };
}

/** Provision a human who owns a freshly bootstrapped organization of their own. */
async function provisionManagedHuman(): Promise<ManagedHuman> {
  return await resolveManagedHuman(await createAuthHuman());
}

/**
 * Assert that a principal reaches NONE of the session surfaces inside `owner`'s
 * personal workspace. Applied to every non-owner principal so a widening at one
 * seam cannot hide behind another seam's denial.
 */
async function expectAllPersonalSessionSurfacesDenied(
  owner: ManagedHuman,
  headers: Record<string, string>,
  expectedStatus = 403,
): Promise<void> {
  const sessionId = await seedSession(owner, owner.personalWorkspaceId);
  const json = { ...headers, "content-type": "application/json" };

  const list = await owner.app.request(
    `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions`,
    { headers },
  );
  expect(list.status).toBe(expectedStatus);

  const pin = await owner.app.request(
    `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions/${sessionId}/pin`,
    { method: "PUT", headers: json, body: JSON.stringify({ pinned: true }) },
  );
  expect(pin.status).toBe(expectedStatus);

  const attention = await owner.app.request(
    `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions/${sessionId}/attention`,
    {
      method: "PUT",
      headers: json,
      body: JSON.stringify({ unread: false, acknowledgedThroughSequence: 0 }),
    },
  );
  expect(attention.status).toBe(expectedStatus);

  const archive = await owner.app.request(
    `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions/${sessionId}/archive`,
    { method: "PUT", headers: json, body: JSON.stringify({ archived: true }) },
  );
  expect(archive.status).toBe(expectedStatus);

  const draft = await owner.app.request(
    `http://x/v1/workspaces/${owner.personalWorkspaceId}/new-session-draft`,
    { method: "PUT", headers: json, body: JSON.stringify(draftBody) },
  );
  expect(draft.status).toBe(expectedStatus);
}

/**
 * Place a brand-new human inside an EXISTING organization through the real 0263
 * invitation lifecycle, so they are a genuine same-organization co-member with
 * their own personal workspace under the same account.
 */
async function inviteIntoOrganization(
  owner: ManagedHuman,
  role: "member" | "admin",
): Promise<ManagedHuman> {
  if (!client) throw new Error("test database unavailable");
  const auth = await createAuthHuman(false);
  const invitation = await createOrganizationInvitation(client.db, {
    organizationId: owner.accountId,
    actorSubjectId: owner.subjectId,
    operationId: crypto.randomUUID(),
    targetSubjectId: auth.subjectId,
    targetEmail: auth.email,
    role,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  });
  await acceptOrganizationInvitation(client.db, {
    organizationId: owner.accountId,
    actorSubjectId: auth.subjectId,
    operationId: crypto.randomUUID(),
    invitationId: invitation.id,
    expectedRevision: invitation.revision,
  });
  return await resolveManagedHuman(auth, owner.accountId);
}

/**
 * Drive the composer-draft seam directly, below the route, with the exception
 * asserted — the same shape `saveActorNewSessionDraft` uses.
 */
async function saveDraftDirectly(
  workspaceId: string,
  accountId: string,
  subjectId: string,
): Promise<{ revision: number }> {
  if (!client) throw new Error("test database unavailable");
  return await withWorkspaceSubjectRls(client.db, workspaceId, subjectId, async (scoped) =>
    scoped.transaction(async (tx) =>
      saveNewSessionDraftInTransaction(tx as unknown as typeof scoped, {
        accountId,
        workspaceId,
        subjectId,
        expectedRevision: 0,
        text: "direct seam draft",
        resources: [],
        tools: [],
        toolsProvided: true,
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        options: {},
        requireWorkspaceMembership: true,
        personalWorkspaceOwnerException: true,
      }),
    ),
  );
}

async function seedSession(human: ManagedHuman, workspaceId: string): Promise<string> {
  if (!client) throw new Error("test database unavailable");
  const session = await createSession(client.db, {
    accountId: human.accountId,
    workspaceId,
    initialMessage: "personal workspace session",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: human.subjectId },
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return session.id;
}

/**
 * Migration 0336 applies the same organization owner/admin product decision to a
 * private fork destination in a SHARED workspace that migration 0323 applies to
 * a private create, so a test that forks privately outside a personal workspace
 * has to represent an organization that has not disabled it. Since 0611 the
 * setting defaults to enabled; this pins an explicit enabled row anyway.
 */
async function enablePrivateSessions(human: ManagedHuman): Promise<void> {
  if (!shared) throw new Error("test database unavailable");
  await shared.admin`
    insert into organization_private_session_settings (
      account_id, enabled, version, updated_by_membership_id
    ) values (${human.accountId}, true, 1, null)
    on conflict (account_id) do update set enabled = true`;
}

async function addOrdinaryWorkspaceMember(
  owner: ManagedHuman,
  member: ManagedHuman,
): Promise<void> {
  if (!shared) throw new Error("test database unavailable");
  await shared.admin`
    insert into workspace_memberships (
      account_id, workspace_id, subject_id, role, permissions
    ) values (
      ${owner.accountId}, ${owner.legacyWorkspaceId}, ${member.subjectId},
      'member',
      '["sessions:read","sessions:create","sessions:control"]'::jsonb
    )`;
}

async function tenancyErrorFact(response: Response): Promise<unknown> {
  const payload = (await response.json()) as {
    error: Record<string, unknown> & { requestId?: string };
  };
  const { requestId: _, ...error } = payload.error;
  return { status: response.status, error };
}

async function requestTenancyOperation(
  app: Hono,
  workspaceId: string,
  sessionId: string,
  headers: Record<string, string>,
  operation: "visibility" | "fork",
  suffix: string,
): Promise<Response> {
  return await app.request(
    `http://x/v1/workspaces/${workspaceId}/sessions/${sessionId}/${operation === "fork" ? "forks" : "visibility"}`,
    {
      method: operation === "fork" ? "POST" : "PUT",
      headers: { ...headers, "content-type": "application/json" },
      body: JSON.stringify(
        operation === "fork"
          ? {
              idempotencyKey: `matrix-fork-${suffix}`,
              visibility: "private",
              workspaceSharedAcknowledged: false,
            }
          : {
              visibility: "private",
              expectedAuthorityEpoch: 1,
              idempotencyKey: `matrix-visibility-${suffix}`,
            },
      ),
    },
  );
}

const draftBody = {
  expectedRevision: 0,
  text: "draft in my own personal workspace",
  resources: [],
  tools: [],
  toolsProvided: true,
  model: "scripted-model",
  reasoningEffort: "medium",
  latencyMode: "standard",
  options: {},
};

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-personal-workspace-session-surface");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error(
        "[api-personal-workspace-session-surface] OPENGENI_REQUIRE_REAL_DB=1 but PostgreSQL is unavailable",
      );
    }
    return;
  }
  client = createDb(shared.appUrl, { max: 8 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

describe("managed-human session surface inside their own personal workspace", () => {
  test("a replacement external key cannot bypass a saved Connect origin revocation", async () => {
    if (!shared || !client) throw new Error("real database required");
    const human = await provisionManagedHuman();
    const identity = await ensureExternalIdentity(client.db, {
      accountId: human.accountId,
      externalId: `connect-origin-${crypto.randomUUID()}`,
    });
    const tokens = [crypto.randomUUID(), crypto.randomUUID()];
    const keys = await Promise.all(
      tokens.map((token) =>
        createOrganizationApiKey(client!.db, {
          accountId: human.accountId,
          name: "Connect origin fixture",
          prefix: "test",
          keyHash: createHash("sha256").update(token).digest("hex"),
          permissions: ["workspace:read", "connections:read", "connections:write"],
        }),
      ),
    );
    const headers = (index: number) => ({
      authorization: `Bearer ${tokens[index]}`,
      "content-type": "application/json",
      "x-opengeni-external-actor": encodeURIComponent(
        JSON.stringify({ mode: "external", identity: { externalId: identity.externalId } }),
      ),
    });
    const base = `/v1/workspaces/${identity.personalWorkspaceId}/connect/attempts`;
    const started = await human.app.request(base, {
      method: "POST",
      headers: headers(0),
      body: JSON.stringify({
        providerId: "mcp-bearer",
        ownership: "personal",
        returnUrl: "https://host.example/complete",
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(started.status).toBe(200);
    const attempt = (await started.json()) as { id: string; revision: number };
    const [origin] =
      await shared.admin`select external_continuation from connect_attempts where id = ${attempt.id}`;
    expect(origin!.external_continuation.actor.authenticatingApiKeyId).toBe(keys[0]!.id);
    expect(JSON.stringify(attempt)).not.toContain(keys[0]!.id);
    await revokeOrganizationApiKey(client.db, human.accountId, keys[0]!.id);
    expect((await human.app.request(`${base}/${attempt.id}`, { headers: headers(1) })).status).toBe(
      200,
    );
    const advance = await human.app.request(`${base}/${attempt.id}/advance`, {
      method: "POST",
      headers: headers(1),
      body: JSON.stringify({
        expectedRevision: attempt.revision,
        idempotencyKey: crypto.randomUUID(),
        action: {
          type: "credentials",
          values: { mcpUrl: "https://mcp.example/tools", token: "fixture-token" },
        },
      }),
    });
    expect(advance.status).toBe(403);
    const [after] =
      await shared.admin`select operation_id, projection from connect_attempts where id = ${attempt.id}`;
    expect(after!.operation_id).toBeNull();
    expect(after!.projection.credentialsCommitted).toBe(false);
  });
  test("organization service Connect remains workspace-owned and callbacks recheck key revocation", async () => {
    if (!shared || !client) throw new Error("real database required");
    const human = await provisionManagedHuman();
    const token = crypto.randomUUID();
    const key = await createOrganizationApiKey(client.db, {
      accountId: human.accountId,
      name: "Connect service",
      prefix: "test",
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: ["workspace:read", "connections:read", "connections:write"],
    });
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    const base = `/v1/workspaces/${human.legacyWorkspaceId}/connect`;
    const begin = await human.app.request(`${base}/attempts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerId: "mcp-bearer",
        ownership: "workspace",
        returnUrl: "https://product.example/settings",
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(begin.status).toBe(200);
    const attempt = (await begin.json()) as { id: string; revision: number };
    const scope = {
      accountId: human.accountId,
      workspaceId: human.legacyWorkspaceId,
      subjectId: `api_key:${key.id}`,
      personalOwnerVerified: false,
    };
    await client.db.transaction((tx) => requireConnectOwnerAuthority(tx, scope));
    const personal = await human.app.request(`${base}/attempts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerId: "mcp-bearer",
        ownership: "personal",
        returnUrl: "https://product.example/settings",
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(personal.status).toBe(403);
    await revokeOrganizationApiKey(client.db, human.accountId, key.id);
    await expect(
      client.db.transaction((tx) => requireConnectOwnerAuthority(tx, scope)),
    ).rejects.toThrow("Connection API key authority changed");
    expect((await human.app.request(`${base}/attempts/${attempt.id}`, { headers })).status).toBe(
      401,
    );
  });
  test("native Connect uses durable personal credential setup and exact receipt replay", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const headers = { cookie: human.cookie, "content-type": "application/json" };
    const base = `/v1/workspaces/${human.personalWorkspaceId}/connect`;
    const catalog = await human.app.request(`${base}/catalog`, { headers });
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toContainEqual(
      expect.objectContaining({
        id: "mcp-bearer",
        readiness: "available",
        ownership: ["workspace", "personal"],
      }),
    );
    // A signed-in person returns only to this deployment's own origins (CASA 5.1.2).
    const external = await human.app.request(`${base}/attempts`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        providerId: "mcp-bearer",
        ownership: "personal",
        returnUrl: "https://HOST.example:443/settings",
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(external.status).toBe(400);
    const returnUrl = "http://127.0.0.1:3000/settings?x=%2f#Exact";
    const input = {
      providerId: "mcp-bearer",
      ownership: "personal",
      returnUrl,
      idempotencyKey: crypto.randomUUID(),
    };
    const begin = await human.app.request(`${base}/attempts`, {
      method: "POST",
      headers,
      body: JSON.stringify(input),
    });
    expect(begin.status).toBe(200);
    const attempt = (await begin.json()) as { id: string; revision: number; state: string };
    expect(attempt.state).toBe("credential_input");
    const operation = {
      expectedRevision: attempt.revision,
      idempotencyKey: crypto.randomUUID(),
      action: {
        type: "credentials",
        values: { mcpUrl: "https://mcp.example/tools", token: "fixture-short-lived" },
      },
    };
    const advance = () =>
      human.app.request(`${base}/attempts/${attempt.id}/advance`, {
        method: "POST",
        headers,
        body: JSON.stringify(operation),
      });
    const completed = await advance();
    expect(completed.status).toBe(200);
    const result = await completed.json();
    expect(result).toMatchObject({
      state: "complete",
      credentialsCommitted: true,
      account: { ownership: "personal" },
    });
    expect(await (await advance()).json()).toEqual(result);
    const [stored] =
      await shared.admin`select return_url from connect_attempts where id = ${attempt.id}`;
    expect(stored!.return_url).toBe(returnUrl);
    expect(JSON.stringify(result)).not.toContain("fixture-short-lived");
    const stranger = await provisionManagedHuman();
    expect(
      (
        await human.app.request(`${base}/attempts/${attempt.id}`, {
          headers: { cookie: stranger.cookie },
        })
      ).status,
    ).toBe(403);
  });
  test("identity link confirmation requires the real native cookie as well as the host challenge", async () => {
    if (!client || !shared) throw new Error("real database required");
    const human = await provisionManagedHuman();
    const identity = await ensureExternalIdentity(client.db, {
      accountId: human.accountId,
      externalId: `link-http-${crypto.randomUUID()}`,
    });
    const token = crypto.randomUUID();
    await createOrganizationApiKey(client.db, {
      accountId: human.accountId,
      name: "Native link HTTP fixture",
      prefix: "test",
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: ["workspace:read", "sessions:read", "sessions:create"],
    });
    const hostHeaders = {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      "x-opengeni-external-actor": encodeURIComponent(
        JSON.stringify({ mode: "external", identity: { externalId: identity.externalId } }),
      ),
    };
    const nativeHeaders = { cookie: human.cookie, "content-type": "application/json" };
    const hostPath = `/v1/workspaces/${identity.personalWorkspaceId}/identity-links`;
    const begin = await human.app.request(hostPath, {
      method: "POST",
      headers: hostHeaders,
      body: JSON.stringify({ permissions: ["workspace:read", "sessions:read", "sessions:create"] }),
    });
    expect(begin.status).toBe(201);
    const pending = (await begin.json()) as {
      link: { id: string; revision: number };
      challenge: string;
    };
    const nativePath = `/v1/workspaces/${human.personalWorkspaceId}/identity-links/${pending.link.id}`;
    const payload = {
      challenge: pending.challenge,
      expectedRevision: pending.link.revision,
      permissions: ["workspace:read", "sessions:read", "sessions:create"],
    };
    const forgedNative = await human.app.request(`${hostPath}/${pending.link.id}/confirm`, {
      method: "POST",
      headers: hostHeaders,
      body: JSON.stringify(payload),
    });
    expect(forgedNative.status).toBe(403);
    const preview = await human.app.request(`${nativePath}/preview`, {
      method: "POST",
      headers: nativeHeaders,
      body: JSON.stringify({ challenge: pending.challenge }),
    });
    expect(preview.status).toBe(200);
    expect(await preview.json()).toMatchObject({
      link: { status: "pending", nativeSubjectId: null },
      nativeSubjectId: human.subjectId,
      organizationId: human.accountId,
      externalIdentity: { externalId: identity.externalId, source: "default" },
    });
    const confirm = await human.app.request(`${nativePath}/confirm`, {
      method: "POST",
      headers: nativeHeaders,
      body: JSON.stringify(payload),
    });
    expect(confirm.status).toBe(200);
    expect(await confirm.json()).toMatchObject({
      status: "active",
      nativeSubjectId: human.subjectId,
      revision: 2,
    });
    const inventoryPath = `/v1/workspaces/${human.personalWorkspaceId}/identity-links`;
    const inventory = await human.app.request(inventoryPath, { headers: nativeHeaders });
    expect(inventory.status).toBe(200);
    const inventoryBody = (await inventory.json()) as {
      links: { id: string }[];
      nextCursor: string | null;
    };
    expect(inventoryBody.links.map((link) => link.id)).toEqual([pending.link.id]);
    expect(inventoryBody.links[0]).toMatchObject({
      externalIdentity: { externalId: identity.externalId, source: identity.source },
    });
    expect(inventoryBody.nextCursor).toBeNull();
    expect(JSON.stringify(inventoryBody)).not.toContain(pending.challenge);
    expect(
      (await human.app.request(`${inventoryPath}?cursor=invalid`, { headers: nativeHeaders }))
        .status,
    ).toBe(400);
    const poll = await human.app.request(`${hostPath}/${pending.link.id}`, {
      headers: hostHeaders,
    });
    expect(poll.status).toBe(200);
    expect(await poll.json()).toMatchObject({ status: "active", revision: 2 });
    const linkedHeaders = {
      ...hostHeaders,
      "x-opengeni-external-actor": encodeURIComponent(
        JSON.stringify({
          mode: "linked_native",
          identity: { externalId: identity.externalId },
          linkId: pending.link.id,
          expectedLinkRevision: 2,
        }),
      ),
    };
    const sessionsPath = `/v1/workspaces/${human.personalWorkspaceId}/sessions`;
    expect((await human.app.request(sessionsPath, { headers: hostHeaders })).status).toBe(403);
    expect((await human.app.request(sessionsPath, { headers: linkedHeaders })).status).toBe(200);
    const start = await human.app.request(sessionsPath, {
      method: "POST",
      headers: linkedHeaders,
      body: JSON.stringify({
        initialMessage: "Linked native fixture",
        idempotencyKey: crypto.randomUUID(),
      }),
    });
    expect(start.status).toBe(202);
    const session = (await start.json()) as { id: string };
    const [accepted] =
      await shared.admin`select turn_id from external_link_turn_authorities where session_id = ${session.id}`;
    expect(accepted).toBeDefined();
    expect(
      await getExternalLinkTurnAuthorization(
        client.db,
        { accountId: human.accountId, workspaceId: human.personalWorkspaceId },
        accepted!.turn_id,
      ),
    ).toMatchObject({ authorized: true });
    const revoke = await human.app.request(`${nativePath}/revoke`, {
      method: "POST",
      headers: nativeHeaders,
      body: JSON.stringify({ expectedRevision: 2 }),
    });
    expect(revoke.status).toBe(200);
    expect(await revoke.json()).toMatchObject({ status: "revoked", revision: 3 });
    expect(
      await getExternalLinkTurnAuthorization(
        client.db,
        { accountId: human.accountId, workspaceId: human.personalWorkspaceId },
        accepted!.turn_id,
      ),
    ).toMatchObject({ authorized: false });
    expect((await human.app.request(sessionsPath, { headers: linkedHeaders })).status).toBe(403);
    expect(
      (await human.app.request(`${sessionsPath}/${session.id}`, { headers: nativeHeaders })).status,
    ).toBe(200);
  });
  test("a never-activated organization gets shared-workspace Only me by default; an owner disable gates fresh creates and a committed key still replays", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    const endpoint = `http://x/v1/workspaces/${owner.legacyWorkspaceId}/sessions`;
    const headers = { cookie: owner.cookie, "content-type": "application/json" };
    const capabilitiesUrl = `http://x/v1/workspaces/${owner.legacyWorkspaceId}/session-tenancy/capabilities`;
    const idempotencyKey = crypto.randomUUID();
    const request = {
      initialMessage: "private organization session",
      visibility: "private",
      idempotencyKey,
    };
    const [receipts] = await shared.admin<Array<{ count: number }>>`
      select count(*)::int as count from session_tenancy_activations
      where account_id = ${owner.accountId}`;
    expect(receipts?.count).toBe(0);

    // No activation receipt and no owner/admin setting row: every organization
    // is activated and Only me defaults to enabled (migration 0611).
    const capabilitiesDefault = await owner.app.request(capabilitiesUrl, {
      headers: { cookie: owner.cookie },
    });
    expect(capabilitiesDefault.status).toBe(200);
    expect(await capabilitiesDefault.json()).toEqual({
      activated: true,
      canCreatePrivate: true,
      defaultVisibility: "workspace",
      reason: "available",
    });
    const createdResponse = await owner.app.request(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    });
    expect(createdResponse.status).toBe(202);
    const created = (await createdResponse.json()) as { id: string };
    const createdDetail = await owner.app.request(
      `http://x/v1/workspaces/${owner.legacyWorkspaceId}/sessions/${created.id}`,
      { headers: { cookie: owner.cookie } },
    );
    expect(createdDetail.status).toBe(200);
    expect(await createdDetail.json()).toMatchObject({
      id: created.id,
      tenancy: { visibility: "private", authorityEpoch: 1, ownedByCurrentUser: true },
    });

    // An explicit owner/admin disable fails fresh creates closed with the
    // precise not-enabled envelope; the committed key still replays.
    await updateOrganizationPrivateSessionSettings(client.db, {
      organizationId: owner.accountId,
      actorSubjectId: owner.subjectId,
      enabled: false,
      expectedVersion: 0,
      operationId: crypto.randomUUID(),
    });
    const capabilitiesDisabled = await owner.app.request(capabilitiesUrl, {
      headers: { cookie: owner.cookie },
    });
    expect(await capabilitiesDisabled.json()).toEqual({
      activated: false,
      canCreatePrivate: false,
      defaultVisibility: "workspace",
      reason: "not_activated",
    });
    const replayResponse = await owner.app.request(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    });
    expect(replayResponse.status).toBe(202);
    expect(await replayResponse.json()).toMatchObject({ id: created.id });

    const freshResponse = await owner.app.request(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify({ ...request, idempotencyKey: crypto.randomUUID() }),
    });
    expect(freshResponse.status).toBe(409);
    expect(await freshResponse.json()).toEqual({
      code: "SESSION_TENANCY_NOT_ACTIVATED",
      message: "Private sessions are not enabled for this organization.",
    });

    const existing = await owner.app.request(
      `http://x/v1/workspaces/${owner.legacyWorkspaceId}/sessions/${created.id}`,
      { headers: { cookie: owner.cookie } },
    );
    expect(existing.status).toBe(200);
    expect(await existing.json()).toMatchObject({
      id: created.id,
      tenancy: { visibility: "private" },
    });
  }, 180_000);

  test("a fresh self-service signup creates Only me chats with no operator activation", async () => {
    if (!shared || !client) return;
    const auth = await createAuthHuman(false);
    const setup = await completeSelfServiceOrganizationSetup(client.db, {
      authUserId: auth.userId,
      actorSubjectId: auth.subjectId,
      organizationName: "Fresh signup",
      operationId: crypto.randomUUID(),
      requestFingerprint: "e".repeat(64),
    });
    const human = await resolveManagedHuman(auth, setup.organizationId);
    expect(human.personalWorkspaceId).toBe(setup.personalWorkspaceId);
    const [receipts] = await shared.admin<Array<{ count: number }>>`
      select count(*)::int as count from session_tenancy_activations
      where account_id = ${setup.organizationId}`;
    expect(receipts?.count).toBe(0);

    const capabilities = await human.app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/session-tenancy/capabilities`,
      { headers: { cookie: human.cookie } },
    );
    expect(capabilities.status).toBe(200);
    expect(await capabilities.json()).toEqual({
      activated: true,
      canCreatePrivate: true,
      defaultVisibility: "workspace",
      reason: "available",
    });
    const created = await human.app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions`,
      {
        method: "POST",
        headers: { cookie: human.cookie, "content-type": "application/json" },
        body: JSON.stringify({
          initialMessage: "my first private chat",
          visibility: "private",
          idempotencyKey: crypto.randomUUID(),
        }),
      },
    );
    expect(created.status).toBe(202);
    const body = (await created.json()) as { id: string };
    const detail = await human.app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions/${body.id}`,
      { headers: { cookie: human.cookie } },
    );
    expect(await detail.json()).toMatchObject({
      id: body.id,
      tenancy: { visibility: "private", ownedByCurrentUser: true },
    });
  }, 180_000);

  test("PUT visibility and POST explicit fork activate only for the canonical owner cookie", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const sessionId = await seedSession(human, human.personalWorkspaceId);
    const headers = { cookie: human.cookie, "content-type": "application/json" };
    const hostOperations: SessionAuthorizationOperation[] = [];
    const app = buildApp(
      {
        authorizeSession: async (input) => {
          hostOperations.push(input.operation);
          return { allowed: true, relatedSessionAccess: "root" };
        },
        resolveListScope: async () => ({ kind: "all" }),
      },
      true,
    );

    const visibility = await app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions/${sessionId}/visibility`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({
          visibility: "private",
          expectedAuthorityEpoch: 1,
          idempotencyKey: "api-personal-visibility",
        }),
      },
    );
    expect(visibility.status).toBe(200);
    expect(await visibility.json()).toMatchObject({
      visibility: "private",
      authorityEpoch: 2,
      changed: true,
      replay: false,
    });

    const fork = await app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions/${sessionId}/forks`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotencyKey: "api-personal-fork",
          visibility: "workspace",
          workspaceSharedAcknowledged: true,
        }),
      },
    );
    expect(fork.status).toBe(201);
    const created = (await fork.json()) as { sessionId: string; eventId: string };
    expect(created).toMatchObject({ visibility: "workspace", authorityEpoch: 1, replay: false });

    const replay = await app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions/${sessionId}/forks`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          idempotencyKey: "api-personal-fork",
          visibility: "workspace",
          workspaceSharedAcknowledged: true,
        }),
      },
    );
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      replay: true,
      sessionId: created.sessionId,
      eventId: created.eventId,
    });
    expect(hostOperations).toEqual(["session.visibility.write", "session.fork.create"]);
  }, 180_000);

  test("a chat its owner makes Only me no longer names itself in another member's inbox", async () => {
    if (!shared || !client) return;
    const db = client.db;
    const reader = await provisionManagedHuman();
    const chatOwner = await inviteIntoOrganization(reader, "member");
    await addOrdinaryWorkspaceMember(reader, chatOwner);
    await enablePrivateSessions(reader);
    const workspaceId = reader.legacyWorkspaceId;
    const sessionId = await seedSession(chatOwner, workspaceId);
    // The reader's own turn in the shared chat leaves them a note without a sender.
    const { turnId } = await withWorkspaceSubjectSessionActivityRls(
      db,
      workspaceId,
      reader.subjectId,
      (scoped) =>
        scoped.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof scoped, {
            accountId: reader.accountId,
            workspaceId,
            sessionId,
            subjectId: reader.subjectId,
            actor: { type: "human", subjectId: reader.subjectId },
            operationKey: crypto.randomUUID(),
            delivery: "send",
            text: "export it",
            resources: [],
            reasoningEffortFallback: "medium",
            source: "user",
          }),
        ),
    );
    await appendSessionEvents(db, workspaceId, sessionId, [
      {
        type: "session.notification.posted",
        turnId,
        payload: { key: "export", title: "Your export", body: "Done", urgency: "normal" },
      },
    ]);
    const rename = async (title: string) => {
      await shared!.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update sessions set title = ${title} where id = ${sessionId}`;
      });
    };
    // The reader's turn has finished by the time the owner changes the chat.
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns set status = 'completed', finished_at = now()
        where id = ${turnId}`;
      await tx`update sessions set status = 'idle', active_turn_id = null
        where id = ${sessionId}`;
    });
    const app = buildApp(undefined, true);
    const inbox = async () => {
      const response = await app.request("http://x/v1/inbox", {
        headers: { cookie: reader.cookie },
      });
      expect(response.status).toBe(200);
      const body = (await response.json()) as { items: Array<Record<string, unknown>> };
      return body.items.filter((item) => item.sessionId === sessionId);
    };

    await rename("Shared plans");
    expect(await inbox()).toMatchObject([
      { title: "Your export", sessionTitle: "Shared plans", sessionAvailable: true },
    ]);

    const visibility = await requestTenancyOperation(
      app,
      workspaceId,
      sessionId,
      { cookie: chatOwner.cookie },
      "visibility",
      "inbox-title",
    );
    expect(visibility.status).toBe(200);
    await rename("Private plans");
    expect(await inbox()).toMatchObject([
      { title: "Your export", sessionTitle: null, eventSequence: null, sessionAvailable: false },
    ]);
  }, 180_000);

  test("tenancy pre-gates are target-blind and each allowed request host-authorizes once", async () => {
    if (!shared || !client) return;
    const caller = await provisionManagedHuman();
    const sessionOwner = await inviteIntoOrganization(caller, "member");
    await addOrdinaryWorkspaceMember(caller, sessionOwner);
    await enablePrivateSessions(caller);

    const sharedSessionId = await seedSession(sessionOwner, caller.legacyWorkspaceId);
    const privateSessionId = await seedSession(sessionOwner, caller.legacyWorkspaceId);
    await transitionSessionVisibility(client.db, {
      workspaceId: caller.legacyWorkspaceId,
      sessionId: privateSessionId,
      actorSubjectId: sessionOwner.subjectId,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: "matrix-private-owner-transition",
    });
    const targetIds = [crypto.randomUUID(), sharedSessionId, privateSessionId];
    const hostOperations: SessionAuthorizationOperation[] = [];
    const app = buildApp(
      {
        authorizeSession: async (input) => {
          hostOperations.push(input.operation);
          return { allowed: true, relatedSessionAccess: "root" };
        },
        resolveListScope: async () => ({ kind: "all" }),
      },
      true,
    );

    const visibilityFacts = [];
    for (const [index, targetId] of targetIds.entries()) {
      visibilityFacts.push(
        await tenancyErrorFact(
          await requestTenancyOperation(
            app,
            caller.legacyWorkspaceId,
            targetId,
            { cookie: caller.cookie },
            "visibility",
            `canonical-visibility-${index}`,
          ),
        ),
      );
    }
    expect(visibilityFacts).toEqual([
      {
        status: 404,
        error: {
          status: 404,
          code: "not_found",
          message: "Session not found.",
          retryable: false,
        },
      },
      visibilityFacts[0],
      visibilityFacts[0],
    ]);

    const missingFork = await tenancyErrorFact(
      await requestTenancyOperation(
        app,
        caller.legacyWorkspaceId,
        targetIds[0]!,
        { cookie: caller.cookie },
        "fork",
        "canonical-fork-missing",
      ),
    );
    const sharedFork = await requestTenancyOperation(
      app,
      caller.legacyWorkspaceId,
      sharedSessionId,
      { cookie: caller.cookie },
      "fork",
      "canonical-fork-shared",
    );
    expect(sharedFork.status).toBe(201);
    expect(await sharedFork.json()).toMatchObject({
      visibility: "private",
      authorityEpoch: 1,
      replay: false,
    });
    const privateFork = await tenancyErrorFact(
      await requestTenancyOperation(
        app,
        caller.legacyWorkspaceId,
        privateSessionId,
        { cookie: caller.cookie },
        "fork",
        "canonical-fork-private",
      ),
    );
    expect(privateFork).toEqual(missingFork);

    // Only each shared-session request reaches the host. The owner-only
    // visibility mutation still denies this member, while the shared-source
    // fork succeeds into fresh member-owned private authority. Missing and
    // another-owner private targets stay non-enumerating.
    expect(hostOperations).toEqual(["session.visibility.write", "session.fork.create"]);

    const token = `ogk_${crypto.randomUUID().replaceAll("-", "")}`;
    await createApiKey(client.db, {
      accountId: caller.accountId,
      workspaceId: caller.legacyWorkspaceId,
      name: "session tenancy matrix key",
      prefix: token.slice(0, 14),
      keyHash: await sha256Hex(token),
      permissions: ["sessions:read", "sessions:create", "sessions:control"],
    });
    for (const operation of ["visibility", "fork"] as const) {
      const facts = [];
      for (const [index, targetId] of targetIds.entries()) {
        facts.push(
          await tenancyErrorFact(
            await requestTenancyOperation(
              app,
              caller.legacyWorkspaceId,
              targetId,
              { authorization: `Bearer ${token}` },
              operation,
              `noncanonical-${operation}-${index}`,
            ),
          ),
        );
      }
      expect(facts[1]).toEqual(facts[0]);
      expect(facts[2]).toEqual(facts[0]);
      expect(facts[0]).toMatchObject({
        status: 403,
        error: { status: 403, code: "forbidden", retryable: false },
      });
    }
    expect(hostOperations).toEqual(["session.visibility.write", "session.fork.create"]);

    // The organization never held an activation receipt (universal since
    // 0611), so there is no activation pre-gate: missing and another owner's
    // private targets keep the identical non-enumerating ordinary denial.
    for (const operation of ["visibility", "fork"] as const) {
      const facts = [];
      for (const [index, targetId] of [targetIds[0]!, privateSessionId].entries()) {
        facts.push(
          await tenancyErrorFact(
            await requestTenancyOperation(
              app,
              caller.legacyWorkspaceId,
              targetId,
              { cookie: caller.cookie },
              operation,
              `receiptless-${operation}-${index}`,
            ),
          ),
        );
      }
      expect(facts[1]).toEqual(facts[0]);
      expect(facts[0]).toMatchObject({ status: 404, error: { status: 404 } });
      expect(JSON.stringify(facts[0])).not.toContain("not_activated");
    }
    expect(hostOperations).toEqual(["session.visibility.write", "session.fork.create"]);
  }, 180_000);

  test("an exact fork receipt replays after its shared source becomes private", async () => {
    if (!shared || !client) return;
    const caller = await provisionManagedHuman();
    const sourceOwner = await inviteIntoOrganization(caller, "member");
    await addOrdinaryWorkspaceMember(caller, sourceOwner);
    await enablePrivateSessions(caller);
    const sourceSessionId = await seedSession(sourceOwner, caller.legacyWorkspaceId);
    const idempotencyKey = `api-private-source-replay-${crypto.randomUUID()}`;
    const hostOperations: SessionAuthorizationOperation[] = [];
    const app = buildApp(
      {
        authorizeSession: async (input) => {
          hostOperations.push(input.operation);
          return { allowed: true, relatedSessionAccess: "root" };
        },
        resolveListScope: async () => ({ kind: "all" }),
      },
      true,
    );
    const url = `http://x/v1/workspaces/${caller.legacyWorkspaceId}/sessions/${sourceSessionId}/forks`;
    const headers = { cookie: caller.cookie, "content-type": "application/json" };
    const request = {
      idempotencyKey,
      visibility: "private",
      workspaceSharedAcknowledged: false,
    };

    const created = await app.request(url, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as { sessionId: string; eventId: string };
    expect(createdBody).toMatchObject({ visibility: "private", replay: false });

    await transitionSessionVisibility(client.db, {
      workspaceId: caller.legacyWorkspaceId,
      sessionId: sourceSessionId,
      actorSubjectId: sourceOwner.subjectId,
      targetVisibility: "user_private",
      expectedAuthorityEpoch: 1,
      operationKey: `api-source-private-${crypto.randomUUID()}`,
    });

    const replay = await app.request(url, {
      method: "POST",
      headers,
      body: JSON.stringify(request),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      replay: true,
      sessionId: createdBody.sessionId,
      eventId: createdBody.eventId,
    });

    const changedBody = await app.request(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...request,
        visibility: "workspace",
        workspaceSharedAcknowledged: true,
      }),
    });
    expect(await tenancyErrorFact(changedBody)).toEqual({
      status: 409,
      error: {
        status: 409,
        code: "idempotency_conflict",
        message: "The idempotency key was already used with different input.",
        retryable: false,
        details: { reason: "operation_reuse" },
      },
    });

    const freshKey = await app.request(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...request,
        idempotencyKey: `api-fresh-private-source-${crypto.randomUUID()}`,
      }),
    });
    expect(await tenancyErrorFact(freshKey)).toEqual({
      status: 404,
      error: {
        status: 404,
        code: "not_found",
        message: "Session not found.",
        retryable: false,
      },
    });
    expect(hostOperations).toEqual(["session.fork.create"]);
  }, 180_000);

  test("the premise: the personal workspace's only workspace_memberships row is its owner's", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const rows = await shared.admin<Array<{ subjectId: string }>>`
      select subject_id as "subjectId" from workspace_memberships
      where workspace_id = ${human.personalWorkspaceId}`;
    expect([...rows]).toEqual([{ subjectId: human.subjectId }]);
    expect(
      await getWorkspaceGrant(client.db, human.subjectId, human.personalWorkspaceId),
    ).toBeNull();
    const [legacyCount] = await shared.admin<Array<{ count: number }>>`
      select count(*)::int as count from workspace_memberships
      where workspace_id = ${human.legacyWorkspaceId} and subject_id = ${human.subjectId}`;
    expect(legacyCount).toEqual({ count: 1 });
  }, 180_000);

  test("GET /v1/workspaces/:id/sessions works in the owner's own personal workspace", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const sessionId = await seedSession(human, human.personalWorkspaceId);

    const legacy = await human.app.request(
      `http://x/v1/workspaces/${human.legacyWorkspaceId}/sessions`,
      { headers: { cookie: human.cookie } },
    );
    expect(legacy.status).toBe(200);

    const response = await human.app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions`,
      { headers: { cookie: human.cookie } },
    );
    expect(response.status).toBe(200);
    const sessions = (await response.json()) as Array<{ id: string }>;
    expect(sessions.map(({ id }) => id)).toContain(sessionId);
  }, 180_000);

  test("PUT /v1/workspaces/:id/sessions/:sessionId/pin works in the owner's own personal workspace", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const sessionId = await seedSession(human, human.personalWorkspaceId);

    const response = await human.app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions/${sessionId}/pin`,
      {
        method: "PUT",
        headers: { cookie: human.cookie, "content-type": "application/json" },
        body: JSON.stringify({ pinned: true }),
      },
    );
    expect(response.status).toBe(200);
    expect((await response.json()) as { id: string; pinned: boolean }).toMatchObject({
      id: sessionId,
      pinned: true,
    });
  }, 180_000);

  test("attention and archive writes work in the owner's own personal workspace", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const sessionId = await seedSession(human, human.personalWorkspaceId);
    const headers = { cookie: human.cookie, "content-type": "application/json" };

    const attention = await human.app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions/${sessionId}/attention`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ unread: true, expectedVersion: 0 }),
      },
    );
    expect(attention.status).toBe(200);
    expect((await attention.json()) as { id: string; unread: boolean }).toMatchObject({
      id: sessionId,
      unread: true,
    });

    const archive = await human.app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions/${sessionId}/archive`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ archived: true, expectedVersion: 0 }),
      },
    );
    expect(archive.status).toBe(200);
    expect((await archive.json()) as { id: string; archived: boolean }).toMatchObject({
      id: sessionId,
      archived: true,
    });
  }, 180_000);

  test("persists and consumes the private create snapshot in the owner's own personal workspace", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const text = "draft in my own private Personal workspace";
    const headers = { cookie: human.cookie, "content-type": "application/json" };

    const response = await human.app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/new-session-draft`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({
          ...draftBody,
          text,
          options: { visibility: "private" },
        }),
      },
    );
    expect(response.status).toBe(200);
    const saved = (await response.json()) as { revision: number };
    expect(saved).toMatchObject({ revision: 1 });

    const createdResponse = await human.app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          initialMessage: text,
          resources: [],
          tools: [],
          model: draftBody.model,
          reasoningEffort: draftBody.reasoningEffort,
          latencyMode: draftBody.latencyMode,
          visibility: "private",
          expectedNewSessionDraftRevision: saved.revision,
          idempotencyKey: crypto.randomUUID(),
        }),
      },
    );
    expect(createdResponse.status).toBe(202);
    const created = (await createdResponse.json()) as { id: string };

    const detail = await human.app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/sessions/${created.id}`,
      { headers: { cookie: human.cookie } },
    );
    expect(detail.status).toBe(200);
    expect(await detail.json()).toMatchObject({
      id: created.id,
      tenancy: { visibility: "private", ownedByCurrentUser: true },
    });
  }, 180_000);
});

describe("the personal-workspace exception stays owner-only", () => {
  test("a human in a DIFFERENT organization never reaches someone else's personal workspace", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    const intruder = await provisionManagedHuman();
    await seedSession(owner, owner.personalWorkspaceId);

    await expectAllPersonalSessionSurfacesDenied(owner, { cookie: intruder.cookie });
  }, 180_000);

  test("a SAME-organization co-member never reaches another member's personal workspace", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    const coMember = await inviteIntoOrganization(owner, "member");
    expect(coMember.accountId).toBe(owner.accountId);
    expect(coMember.personalWorkspaceId).not.toBe(owner.personalWorkspaceId);
    const sessionId = await seedSession(owner, owner.personalWorkspaceId);

    const list = await coMember.app.request(
      `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions`,
      { headers: { cookie: coMember.cookie } },
    );
    expect(list.status).toBe(403);

    const pin = await coMember.app.request(
      `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions/${sessionId}/pin`,
      {
        method: "PUT",
        headers: { cookie: coMember.cookie, "content-type": "application/json" },
        body: JSON.stringify({ pinned: true }),
      },
    );
    expect(pin.status).toBe(403);

    const draft = await coMember.app.request(
      `http://x/v1/workspaces/${owner.personalWorkspaceId}/new-session-draft`,
      {
        method: "PUT",
        headers: { cookie: coMember.cookie, "content-type": "application/json" },
        body: JSON.stringify(draftBody),
      },
    );
    expect(draft.status).toBe(403);

    // ...while their OWN personal workspace still works, so this is the
    // exception being owner-scoped rather than the co-member being broken.
    const own = await coMember.app.request(
      `http://x/v1/workspaces/${coMember.personalWorkspaceId}/sessions`,
      { headers: { cookie: coMember.cookie } },
    );
    expect(own.status).toBe(200);
  }, 180_000);

  test("the organization OWNER never reaches a member's personal workspace", async () => {
    if (!shared || !client) return;
    // `owner` bootstraps the organization, so their membership role is `owner`.
    const organizationOwner = await provisionManagedHuman();
    const member = await inviteIntoOrganization(organizationOwner, "member");
    const [role] = await shared.admin<Array<{ role: string }>>`
      select role from organization_memberships
      where account_id = ${organizationOwner.accountId}
        and subject_id = ${organizationOwner.subjectId}`;
    expect(role).toEqual({ role: "owner" });

    // Denied at every route seam ...
    await expectAllPersonalSessionSurfacesDenied(member, { cookie: organizationOwner.cookie });

    // ... and still denied below the route with the exception forced on, so
    // owning the organization is not authority over a member's private
    // workspace at either layer.
    const sessionId = await seedSession(member, member.personalWorkspaceId);
    await expect(
      listSessionsForSubject(client.db, member.personalWorkspaceId, {
        subjectId: organizationOwner.subjectId,
        personalWorkspaceOwnerException: true,
      }),
    ).rejects.toBeInstanceOf(SessionListAccessError);
    await expect(
      setSessionPin(client.db, {
        workspaceId: member.personalWorkspaceId,
        subjectId: organizationOwner.subjectId,
        sessionId,
        pinned: true,
        personalWorkspaceOwnerException: true,
      }),
    ).rejects.toBeInstanceOf(SessionPinAccessError);
    await expect(
      saveDraftDirectly(member.personalWorkspaceId, member.accountId, organizationOwner.subjectId),
    ).rejects.toBeInstanceOf(NewSessionDraftAccessError);
  }, 180_000);

  test("a SAME-organization ADMIN never reaches another member's personal workspace", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    const administrator = await inviteIntoOrganization(owner, "admin");
    expect(administrator.accountId).toBe(owner.accountId);
    const [role] = await shared.admin<Array<{ role: string }>>`
      select role from organization_memberships
      where account_id = ${owner.accountId} and subject_id = ${administrator.subjectId}`;
    expect(role).toEqual({ role: "admin" });
    const sessionId = await seedSession(owner, owner.personalWorkspaceId);

    const list = await administrator.app.request(
      `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions`,
      { headers: { cookie: administrator.cookie } },
    );
    expect(list.status).toBe(403);

    const pin = await administrator.app.request(
      `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions/${sessionId}/pin`,
      {
        method: "PUT",
        headers: { cookie: administrator.cookie, "content-type": "application/json" },
        body: JSON.stringify({ pinned: true }),
      },
    );
    expect(pin.status).toBe(403);

    const draft = await administrator.app.request(
      `http://x/v1/workspaces/${owner.personalWorkspaceId}/new-session-draft`,
      {
        method: "PUT",
        headers: { cookie: administrator.cookie, "content-type": "application/json" },
        body: JSON.stringify(draftBody),
      },
    );
    expect(draft.status).toBe(403);
  }, 180_000);

  /**
   * A workspace-scoped API key minted ON the personal workspace returns
   * 200 / 403 / 200 on pristine `origin/main`, and this change does not alter
   * that. What makes it SAFE is not those statuses — it is that **the principal
   * cannot be constructed in production at all**.
   *
   * `POST /v1/workspaces/:id/api-keys` (the only production caller of
   * `createApiKey`) requires `api_keys:manage`, and
   * `managedPersonalWorkspacePermissions` does NOT include it. So the owner's own
   * cookie session cannot mint a key on their personal workspace. The test below
   * mints one BELOW the route, via `createApiKey` directly — something no
   * production path does.
   *
   * The unreachability is therefore the property worth pinning, and it is
   * asserted first. If the route ever grants `api_keys:manage` there, that
   * assertion fails and this comment becomes the explanation, instead of a green
   * 200 quietly becoming a real hole.
   */
  test("the route REFUSES to mint an API key on a personal workspace (the property that makes the next case safe)", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();

    const minted = await owner.app.request(
      `http://x/v1/workspaces/${owner.personalWorkspaceId}/api-keys`,
      {
        method: "PUT",
        headers: { cookie: owner.cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "k", permissions: ["sessions:read"] }),
      },
    );
    // PUT is not registered; the real verb is POST. Assert the real one.
    expect([404, 405]).toContain(minted.status);

    const posted = await owner.app.request(
      `http://x/v1/workspaces/${owner.personalWorkspaceId}/api-keys`,
      {
        method: "POST",
        headers: { cookie: owner.cookie, "content-type": "application/json" },
        body: JSON.stringify({ name: "k", permissions: ["sessions:read"] }),
      },
    );
    expect(posted.status).toBe(403);
    expect(await posted.text()).toContain(missingPermissionMessage("api_keys:manage"));
    expect(managedPersonalWorkspacePermissions).not.toContain("api_keys:manage");
  }, 180_000);

  /**
   * Reachable only BELOW the route (see above). Pinned so any drift in the
   * seams' treatment of an `api_key:` subject is visible, NOT as an endorsement
   * of the 200s: those are safe only because the route denies minting.
   *
   * Recorded while pinning this: such a key also OUTLIVES the authority that
   * would have created it — suspending the organization membership takes the
   * owner's cookie to 403 while the key keeps working. One more reason the
   * unreachability above is the real guard.
   */
  test("a DB-layer-minted workspace API key behaves exactly as it did before the fix, and outlives the membership", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    const token = `ogk_${crypto.randomUUID().replaceAll("-", "")}`;
    await createApiKey(client.db, {
      accountId: owner.accountId,
      workspaceId: owner.personalWorkspaceId,
      name: "personal workspace api key",
      prefix: token.slice(0, 14),
      keyHash: await sha256Hex(token),
      permissions: ["sessions:read", "sessions:create", "sessions:control"],
    });
    const sessionId = await seedSession(owner, owner.personalWorkspaceId);
    const headers = { authorization: `Bearer ${token}` };
    const json = { ...headers, "content-type": "application/json" };
    const listUrl = `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions`;

    expect((await owner.app.request(listUrl, { headers })).status).toBe(200);
    expect(
      (
        await owner.app.request(
          `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions/${sessionId}/pin`,
          { method: "PUT", headers: json, body: JSON.stringify({ pinned: true }) },
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await owner.app.request(
          `http://x/v1/workspaces/${owner.personalWorkspaceId}/new-session-draft`,
          { method: "PUT", headers: json, body: JSON.stringify(draftBody) },
        )
      ).status,
    ).toBe(200);

    // The key is an `api_key:` subject, so the exception's resolver can never
    // answer for it: it short-circuits to the plain membership answer, which is
    // false in a workspace that has no membership rows at all.
    expect(
      await withWorkspaceSubjectRls(
        client.db,
        owner.personalWorkspaceId,
        "api_key:probe",
        async (scoped) =>
          await subjectHasLiveWorkspaceAuthorityInScope(scoped, {
            accountId: owner.accountId,
            workspaceId: owner.personalWorkspaceId,
            subjectId: "api_key:probe",
          }),
      ),
    ).toBe(false);

    // Outlives the authority: the owner loses access, the key does not.
    //
    // This used to surface as a 500: managed-access refresh projected the
    // terminal membership through the fallback organization, which raised
    // `assert_active_managed_human_organization_membership` with nothing to
    // convert it (recorded here as pre-existing on `origin/main` 6f61d6ee).
    // Migration 0348 removed that fallback projection, so a terminal-only
    // membership is now a bounded empty access context and the route denies
    // cleanly with 403 — the same bounded state the onboarding contract reports
    // as `unavailable`. The point of this assertion is unchanged: whatever the
    // owner gets, it is never 200, and the key still gets 200.
    await shared.admin`
      update organization_memberships set status = 'suspended'
      where account_id = ${owner.accountId} and subject_id = ${owner.subjectId}`;
    const ownerAfterSuspension = await owner.app.request(listUrl, {
      headers: { cookie: owner.cookie },
    });
    expect(ownerAfterSuspension.status).toBe(403);
    expect(ownerAfterSuspension.status).not.toBe(200);
    expect((await owner.app.request(listUrl, { headers })).status).toBe(200);
  }, 180_000);

  test("a revoked legacy account-admin API key never reaches a personal workspace's session surface", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    const token = `ogk_${crypto.randomUUID().replaceAll("-", "")}`;
    const apiKey = await createApiKey(client.db, {
      accountId: owner.accountId,
      workspaceId: null,
      name: "account admin",
      prefix: token.slice(0, 14),
      keyHash: await sha256Hex(token),
      permissions: ["account:read", "account:admin"],
    });
    expect(apiKey.revokedAt).not.toBeNull();

    await expectAllPersonalSessionSurfacesDenied(owner, { authorization: `Bearer ${token}` }, 401);
  }, 180_000);

  test("a delegated service initiator never reaches the personal workspace", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    await seedSession(owner, owner.personalWorkspaceId);
    const token = await signDelegatedAccessToken(delegationSecret, {
      accountId: owner.accountId,
      workspaceId: owner.personalWorkspaceId,
      subjectId: owner.subjectId,
      permissions: ["sessions:read", "sessions:control"],
      principalKind: "service",
      serviceInitiator: { kind: "service", subjectId: "service:embedding-host" },
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    });

    await expectAllPersonalSessionSurfacesDenied(owner, { authorization: `Bearer ${token}` });
  }, 180_000);

  test("a delegated bearer with a substituted user: subject never reaches the personal workspace", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    await seedSession(owner, owner.personalWorkspaceId);
    const token = await signDelegatedAccessToken(delegationSecret, {
      accountId: owner.accountId,
      workspaceId: owner.personalWorkspaceId,
      subjectId: owner.subjectId,
      subjectLabel: "substituted owner",
      permissions: ["sessions:read", "sessions:control"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    });

    await expectAllPersonalSessionSurfacesDenied(owner, { authorization: `Bearer ${token}` });
  }, 180_000);

  test("an unauthenticated request fails closed rather than defaulting to the exception", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();

    // No cookie, no bearer: `resolveAccessContext` returns null, so no context is
    // ever stamped and there is nothing for the exception to key off.
    const list = await owner.app.request(
      `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions`,
    );
    expect(list.status).toBe(401);
  }, 180_000);

  // Migration 1159 lets the owner's own row exist in their Personal workspace.
  // The row must not let anyone who merely names the owner in: only verified
  // owning-user proof reaches Personal, with or without the row.
  test("the owner's own membership row gives a delegated bearer naming the owner nothing", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    const [ownerRow] = await shared.admin<Array<{ permissions: string[] }>>`
      select permissions from workspace_memberships
      where workspace_id = ${owner.personalWorkspaceId} and subject_id = ${owner.subjectId}`;
    expect(ownerRow?.permissions).toEqual([...managedPersonalWorkspacePermissions]);

    // A token for the Personal workspace itself, and one for the owner's
    // shared workspace that then asks for Personal.
    for (const workspaceId of [owner.personalWorkspaceId, owner.legacyWorkspaceId]) {
      const token = await signDelegatedAccessToken(delegationSecret, {
        accountId: owner.accountId,
        workspaceId,
        subjectId: owner.subjectId,
        permissions: ["workspace:read", "sessions:read", "sessions:control"],
        principalKind: "human_session",
        exp: Math.floor(Date.now() / 1_000) + 3_600,
      });
      await expectAllPersonalSessionSurfacesDenied(owner, { authorization: `Bearer ${token}` });
    }

    // The owner's own cookie keeps working.
    const list = await owner.app.request(
      `http://x/v1/workspaces/${owner.personalWorkspaceId}/sessions`,
      { headers: { cookie: owner.cookie } },
    );
    expect(list.status).toBe(200);
  }, 180_000);

  test("nobody can create a workspace that claims a Personal workspace's identity", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    const json = { cookie: owner.cookie, "content-type": "application/json" };
    const claimed = {
      externalSource: "opengeni:organization-membership",
      externalId: `${owner.accountId}:user:not-yet-a-member-${crypto.randomUUID()}`,
    };
    const created = await owner.app.request("http://x/v1/workspaces", {
      method: "POST",
      headers: json,
      body: JSON.stringify({ accountId: owner.accountId, name: "Claimed", ...claimed }),
    });
    expect(created.status).toBe(422);
    const ensured = await owner.app.request("http://x/v1/workspaces/external", {
      method: "PUT",
      headers: json,
      body: JSON.stringify({ accountId: owner.accountId, name: "Claimed", ...claimed }),
    });
    expect(ensured.status).toBe(422);
    const [count] = await shared.admin<Array<{ count: number }>>`
      select count(*)::int as count from workspaces
      where account_id = ${owner.accountId} and external_id = ${claimed.externalId}`;
    expect(count).toEqual({ count: 0 });
  }, 180_000);
});

/**
 * Defence in depth. In today's routes a same-organization co-member or admin is
 * denied by `accessGrantAuthorization` before the exception is ever consulted —
 * they hold no grant on another member's personal workspace. These tests call
 * the database seams DIRECTLY with `personalWorkspaceOwnerException: true`, the
 * strongest thing the API layer could ever assert, to prove the exception is
 * still owner-scoped if that outer layer is widened later.
 */
describe("the exception is owner-scoped at the database seam, not only at the route", () => {
  for (const role of ["admin", "member"] as const) {
    test(`a same-organization ${role.toUpperCase()} is denied at every seam even when the caller asserts the exception`, async () => {
      if (!shared || !client) return;
      const owner = await provisionManagedHuman();
      const other = await inviteIntoOrganization(owner, role);
      const sessionId = await seedSession(owner, owner.personalWorkspaceId);

      await expect(
        listSessionsForSubject(client.db, owner.personalWorkspaceId, {
          subjectId: other.subjectId,
          personalWorkspaceOwnerException: true,
        }),
      ).rejects.toBeInstanceOf(SessionListAccessError);

      await expect(
        setSessionPin(client.db, {
          workspaceId: owner.personalWorkspaceId,
          subjectId: other.subjectId,
          sessionId,
          pinned: true,
          personalWorkspaceOwnerException: true,
        }),
      ).rejects.toBeInstanceOf(SessionPinAccessError);

      await expect(
        setSessionAttention(client.db, {
          workspaceId: owner.personalWorkspaceId,
          subjectId: other.subjectId,
          sessionId,
          unread: true,
          personalWorkspaceOwnerException: true,
        }),
      ).rejects.toBeInstanceOf(SessionPinAccessError);

      await expect(
        saveDraftDirectly(owner.personalWorkspaceId, owner.accountId, other.subjectId),
      ).rejects.toBeInstanceOf(NewSessionDraftAccessError);

      // The same assertions for the OWNER resolve, so each denial is about whose
      // pointer names this workspace, not about the flag being inert.
      const ownerPage = await listSessionsForSubject(client.db, owner.personalWorkspaceId, {
        subjectId: owner.subjectId,
        personalWorkspaceOwnerException: true,
      });
      expect(ownerPage.sessions).toHaveLength(1);
      expect(
        await setSessionPin(client.db, {
          workspaceId: owner.personalWorkspaceId,
          subjectId: owner.subjectId,
          sessionId,
          pinned: true,
          personalWorkspaceOwnerException: true,
        }),
      ).toMatchObject({ id: sessionId, pinned: true });
      expect(
        await setSessionAttention(client.db, {
          workspaceId: owner.personalWorkspaceId,
          subjectId: owner.subjectId,
          sessionId,
          unread: true,
          personalWorkspaceOwnerException: true,
        }),
      ).toMatchObject({ id: sessionId, unread: true });
      expect(
        await saveDraftDirectly(owner.personalWorkspaceId, owner.accountId, owner.subjectId),
      ).toMatchObject({ revision: 1 });
    }, 180_000);
  }

  test("a SUSPENDED organization membership loses the exception at every seam", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    const suspended = await inviteIntoOrganization(owner, "member");
    const sessionId = await seedSession(suspended, suspended.personalWorkspaceId);

    // Their own personal workspace works while the membership is active ...
    expect(
      (
        await listSessionsForSubject(client.db, suspended.personalWorkspaceId, {
          subjectId: suspended.subjectId,
          personalWorkspaceOwnerException: true,
        })
      ).sessions,
    ).toHaveLength(1);

    await shared.admin`
      update organization_memberships set status = 'suspended'
      where account_id = ${owner.accountId} and subject_id = ${suspended.subjectId}`;

    // ... and stops the moment the membership is no longer active. The pointer
    // alone is not authority; the membership carrying it must be live.
    await expect(
      listSessionsForSubject(client.db, suspended.personalWorkspaceId, {
        subjectId: suspended.subjectId,
        personalWorkspaceOwnerException: true,
      }),
    ).rejects.toBeInstanceOf(SessionListAccessError);
    await expect(
      setSessionPin(client.db, {
        workspaceId: suspended.personalWorkspaceId,
        subjectId: suspended.subjectId,
        sessionId,
        pinned: true,
        personalWorkspaceOwnerException: true,
      }),
    ).rejects.toBeInstanceOf(SessionPinAccessError);
    await expect(
      setSessionAttention(client.db, {
        workspaceId: suspended.personalWorkspaceId,
        subjectId: suspended.subjectId,
        sessionId,
        unread: true,
        personalWorkspaceOwnerException: true,
      }),
    ).rejects.toBeInstanceOf(SessionPinAccessError);
    await expect(
      saveDraftDirectly(suspended.personalWorkspaceId, suspended.accountId, suspended.subjectId),
    ).rejects.toBeInstanceOf(NewSessionDraftAccessError);
  }, 180_000);
});

describe("namedSubjectHasLiveWorkspaceAuthority does not leak its probed subject", () => {
  test("the caller's subject GUC survives the probe, and an unset one stays unset", async () => {
    if (!shared || !client) return;
    const caller = await provisionManagedHuman();
    const probed = await provisionManagedHuman();

    // `withRlsContext` restores account_id/workspace_id when unwinding a nested
    // scope but NOT subject_id, so without an explicit restore the probed
    // subject would leak out of the savepoint and silently re-scope every
    // remaining statement in the caller's transaction to whoever was probed.
    const observed = await withWorkspaceSubjectRls(
      client.db,
      caller.personalWorkspaceId,
      caller.subjectId,
      async (scoped) => {
        await namedSubjectHasLiveWorkspaceAuthority(scoped, {
          accountId: probed.accountId,
          workspaceId: probed.personalWorkspaceId,
          subjectId: probed.subjectId,
        });
        return await rlsSubjectIdOrEmpty(scoped);
      },
    );
    expect(observed).toBe(caller.subjectId);
    expect(observed).not.toBe(probed.subjectId);

    // A transaction that never had a subject must end with it still unset, not
    // pinned to the probed one. "" is the canonical unset for this GUC.
    const fromUnset = await withRlsContext(
      client.db,
      { accountId: caller.accountId, workspaceId: null },
      async (scoped) => {
        await namedSubjectHasLiveWorkspaceAuthority(scoped, {
          accountId: probed.accountId,
          workspaceId: probed.personalWorkspaceId,
          subjectId: probed.subjectId,
        });
        return await rlsSubjectIdOrEmpty(scoped);
      },
    );
    expect(fromUnset).toBe("");
  }, 180_000);
});

describe("the in-scope resolver refuses to be an arbitrary-subject oracle", () => {
  test("naming a subject other than the transaction's own scope throws", async () => {
    if (!shared || !client) return;
    const owner = await provisionManagedHuman();
    const intruder = await provisionManagedHuman();

    // The owner's own subject, under the owner's own scope, resolves true.
    expect(
      await withWorkspaceSubjectRls(
        client.db,
        owner.personalWorkspaceId,
        owner.subjectId,
        async (scoped) =>
          await subjectHasLiveWorkspaceAuthorityInScope(scoped, {
            accountId: owner.accountId,
            workspaceId: owner.personalWorkspaceId,
            subjectId: owner.subjectId,
          }),
      ),
    ).toBe(true);

    // Substituting the owner's subject while the transaction is scoped to the
    // intruder must not answer the question at all — not even `false`, because a
    // caller must never be able to ask about a subject it did not authenticate.
    await expect(
      withWorkspaceSubjectRls(
        client.db,
        owner.personalWorkspaceId,
        intruder.subjectId,
        async (scoped) =>
          await subjectHasLiveWorkspaceAuthorityInScope(scoped, {
            accountId: owner.accountId,
            workspaceId: owner.personalWorkspaceId,
            subjectId: owner.subjectId,
          }),
      ),
    ).rejects.toThrow(/does not match the applied RLS scope/);
  }, 180_000);
});

describe("managed personal-resource grant HTTP lifecycle", () => {
  test("returns empty discovery pages before activation while mutation stays denied", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const app = buildApp(undefined, true);
    const headers = { cookie: human.cookie, "content-type": "application/json" };

    for (const resourceKind of ["variable_set", "rig"] as const) {
      const listResponse = await app.request(
        `http://x/v1/workspaces/${human.personalWorkspaceId}/user-resource-authorities?scope=user&resourceKind=${resourceKind}`,
        { headers },
      );
      expect(listResponse.status).toBe(200);
      expect(await listResponse.json()).toEqual({
        scope: "user",
        authorities: [],
        nextCursor: null,
      });
    }

    const rigCatalogResponse = await app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/rigs`,
      { headers },
    );
    expect(rigCatalogResponse.status).toBe(200);
    expect(await rigCatalogResponse.json()).toEqual([]);

    const issueResponse = await app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/user-resource-authorities/${crypto.randomUUID()}/grants`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          scope: "user",
          resourceKind: "variable_set",
          mode: "always",
          context: "user_private",
          workspaceSharedAcknowledged: false,
        }),
      },
    );
    expect(issueResponse.status).toBe(403);
  }, 180_000);

  test("returns RFC3339 expiry/revoke times, reissues expiry, and revokes without connections:read", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const [membership] = await shared.admin<Array<{ id: string }>>`
      select id from organization_memberships
      where account_id = ${human.accountId} and subject_id = ${human.subjectId}`;
    if (!membership) throw new Error("managed human membership missing");
    const authorityId = crypto.randomUUID();
    await shared.admin`
      insert into organization_user_resource_authorities (
        id, account_id, organization_membership_id, resource_kind, resource_id,
        origin_workspace_id, generation, status
      ) values (
        ${authorityId}, ${human.accountId}, ${membership.id}, 'document',
        ${crypto.randomUUID()}, ${human.personalWorkspaceId}, 1, 'active'
      )`;
    const app = buildApp(undefined, true);
    const headers = { cookie: human.cookie, "content-type": "application/json" };
    const issue = async (workspaceId: string): Promise<Response> =>
      await app.request(
        `http://x/v1/workspaces/${workspaceId}/user-resource-authorities/${authorityId}/grants`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            scope: "user",
            resourceKind: "document",
            mode: "always",
            context: "user_private",
          }),
        },
      );

    const firstResponse = await issue(human.personalWorkspaceId);
    expect(firstResponse.status).toBe(200);
    const first = (await firstResponse.json()) as { grant: { grantId: string } };
    await shared.admin`
      update organization_user_resource_grants
      set expires_at = clock_timestamp() - interval '1 second'
      where id = ${first.grant.grantId}`;

    const listResponse = await app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/user-resource-authorities?scope=user&resourceKind=document`,
      { headers },
    );
    expect(listResponse.status).toBe(200);
    const listed = (await listResponse.json()) as {
      authorities: Array<{
        grants: Array<{ grantId: string; status: string; expiresAt: string | null }>;
      }>;
    };
    const expired = listed.authorities
      .flatMap((authority) => authority.grants)
      .find((grant) => grant.grantId === first.grant.grantId);
    expect(expired).toMatchObject({ status: "expired" });
    expect(expired?.expiresAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/u);

    const reissueResponse = await issue(human.personalWorkspaceId);
    expect(reissueResponse.status).toBe(200);
    const reissued = (await reissueResponse.json()) as { grant: { grantId: string } };
    expect(reissued.grant.grantId).not.toBe(first.grant.grantId);

    const routeGrantResponse = await issue(human.legacyWorkspaceId);
    expect(routeGrantResponse.status).toBe(200);
    const routeGrant = (await routeGrantResponse.json()) as { grant: { grantId: string } };
    await shared.admin`
      update workspace_memberships
      set permissions = permissions - 'connections:read'
      where account_id = ${human.accountId}
        and workspace_id = ${human.legacyWorkspaceId}
        and subject_id = ${human.subjectId}`;

    const revokeResponse = await app.request(
      `http://x/v1/workspaces/${human.legacyWorkspaceId}/user-resource-authorities/grants/${routeGrant.grant.grantId}?scope=user`,
      { method: "DELETE", headers },
    );
    expect(revokeResponse.status).toBe(200);
    const revoked = (await revokeResponse.json()) as {
      grant: { status: string; revokedAt: string };
    };
    expect(revoked.grant.status).toBe("revoked");
    expect(revoked.grant.revokedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/u);
  }, 180_000);

  test("Where it works lists your workspaces for your own login and switches one", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const other = await provisionManagedHuman();
    const app = buildApp(undefined, true);
    const headers = { cookie: human.cookie, "content-type": "application/json" };
    // Your own login, added in the shared workspace: it starts on there.
    const loginId = await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${human.accountId}, true),
        set_config('opengeni.workspace_id', ${human.legacyWorkspaceId}, true),
        set_config('opengeni.subject_id', ${human.subjectId}, true)`;
      const [row] = await tx<Array<{ id: string }>>`
        insert into connections (account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted)
        values (${human.accountId}, ${human.legacyWorkspaceId}, ${human.subjectId}, 'linear.app', 'oauth2', 'ciphertext')
        returning id`;
      return row!.id;
    });
    const reach = async (workspaceId: string, resourceId = loginId) =>
      await app.request(
        `http://x/v1/workspaces/${workspaceId}/own-resources/reach?resourceKind=connection&resourceId=${resourceId}`,
        { headers },
      );

    const listed = await reach(human.personalWorkspaceId);
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as {
      workspaces: Array<{ workspaceId: string; personal: boolean; current: boolean; on: boolean }>;
    };
    expect(
      body.workspaces.map(({ workspaceId, personal, current, on }) => ({
        workspaceId,
        personal,
        current,
        on,
      })),
    ).toEqual([
      { workspaceId: human.personalWorkspaceId, personal: true, current: true, on: true },
      { workspaceId: human.legacyWorkspaceId, personal: false, current: false, on: true },
    ]);
    expect(body.workspaces[0]).toMatchObject({ alwaysOn: true, canChange: false });

    const off = await app.request(
      `http://x/v1/workspaces/${human.legacyWorkspaceId}/own-resources/reach`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ resourceKind: "connection", resourceId: loginId, on: false }),
      },
    );
    expect(off.status).toBe(200);
    expect(await off.json()).toMatchObject({
      workspace: { workspaceId: human.legacyWorkspaceId, current: true, on: false },
    });
    const personalOff = await app.request(
      `http://x/v1/workspaces/${human.personalWorkspaceId}/own-resources/reach`,
      {
        method: "PUT",
        headers,
        body: JSON.stringify({ resourceKind: "connection", resourceId: loginId, on: false }),
      },
    );
    expect(personalOff.status).toBe(422);

    // Not yours, or not a thing at all: not found where you asked.
    expect((await reach(human.legacyWorkspaceId, crypto.randomUUID())).status).toBe(404);
    expect(
      (
        await app.request(
          `http://x/v1/workspaces/${other.personalWorkspaceId}/own-resources/reach?resourceKind=connection&resourceId=${loginId}`,
          { headers: { cookie: other.cookie } },
        )
      ).status,
    ).toBe(404);
  }, 180_000);

  test("turning your own login on where its connector isn't on turns the connector on, or says an admin must", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const app = buildApp(undefined, true);
    const headers = { cookie: human.cookie, "content-type": "application/json" };
    const suffix = crypto.randomUUID().slice(0, 8);
    const endpoint = `https://notes-${suffix}.example.test/mcp`;
    const providerDomain = `notes-${suffix}.example.test`;
    const capabilityId = `mcp:notes-${suffix}`;
    // Your own sign-in to a connector, added in your Personal workspace.
    const loginId = await shared.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${human.accountId}, true),
        set_config('opengeni.workspace_id', ${human.personalWorkspaceId}, true),
        set_config('opengeni.subject_id', ${human.subjectId}, true)`;
      const [row] = await tx<Array<{ id: string }>>`
        insert into connections (
          account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted, metadata
        ) values (
          ${human.accountId}, ${human.personalWorkspaceId}, ${human.subjectId}, ${providerDomain},
          'oauth2', 'ciphertext', ${tx.json({ mcpUrl: endpoint })}
        ) returning id`;
      return row!.id;
    });
    const turnOn = async () =>
      await app.request(`http://x/v1/workspaces/${human.legacyWorkspaceId}/own-resources/reach`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ resourceKind: "connection", resourceId: loginId, on: true }),
      });
    const here = async () => {
      const response = await app.request(
        `http://x/v1/workspaces/${human.legacyWorkspaceId}/own-resources/reach?resourceKind=connection&resourceId=${loginId}`,
        { headers },
      );
      const body = (await response.json()) as {
        workspaces: Array<{ workspaceId: string; on: boolean; connectorOff?: boolean }>;
      };
      return body.workspaces.find((row) => row.workspaceId === human.legacyWorkspaceId);
    };
    expect(await here()).toMatchObject({ on: false, connectorOff: true });

    // The shared workspace has no such connector: an admin has to add it.
    // Nothing changes.
    const refused = await turnOn();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: {
        message:
          "Only an admin can add this connector to this workspace. Ask one to add it, then use your login here.",
        details: { code: "own_login_connector_needs_admin" },
      },
    });
    expect(await here()).toMatchObject({ on: false, connectorOff: true });

    // Once it is in the workspace's catalog, one switch turns it on with the login.
    await shared.admin`insert into capability_catalog_items (
        id, account_id, workspace_id, kind, source, name, endpoint_url,
        auth_model, auth_kind, provider_domain, mcp_url, metadata
      ) values (
        ${capabilityId}, ${human.accountId}, ${human.legacyWorkspaceId}, 'mcp', 'manual', 'Notes',
        ${endpoint}, 'oauth2', 'oauth2', ${providerDomain}, ${endpoint},
        ${shared.admin.json({ mcpServerId: capabilityId.slice("mcp:".length) })}
      )`;
    const turnedOn = await turnOn();
    expect(turnedOn.status).toBe(200);
    const saved = (await turnedOn.json()) as { workspace: Record<string, unknown> };
    expect(saved.workspace).toMatchObject({ workspaceId: human.legacyWorkspaceId, on: true });
    expect(saved.workspace).not.toHaveProperty("connectorOff");
    const [installed] = await shared.admin<
      Array<{ status: string; config: Record<string, unknown> }>
    >`
      select status, config from capability_installations
      where workspace_id = ${human.legacyWorkspaceId} and capability_id = ${capabilityId}`;
    expect(installed).toMatchObject({
      status: "active",
      config: { connectionRef: { providerDomain, kind: "oauth2", subjectScope: "subject" } },
    });
  }, 180_000);

  test("My things lists your own logins with where each works, and nobody else's", async () => {
    if (!shared || !client) return;
    const human = await provisionManagedHuman();
    const other = await provisionManagedHuman();
    const app = buildApp(undefined, true);
    const addLogin = async (person: typeof human, domain: string) =>
      await shared!.admin.begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${person.accountId}, true),
          set_config('opengeni.workspace_id', ${person.legacyWorkspaceId}, true),
          set_config('opengeni.subject_id', ${person.subjectId}, true)`;
        const [row] = await tx<Array<{ id: string }>>`
          insert into connections (account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted)
          values (${person.accountId}, ${person.legacyWorkspaceId}, ${person.subjectId}, ${domain}, 'oauth2', 'ciphertext')
          returning id`;
        return row!.id;
      });
    const linear = await addLogin(human, "linear.app");
    const notion = await addLogin(human, "notion.so");
    await addLogin(other, "github.com");

    const listed = await app.request(
      `http://x/v1/workspaces/${human.legacyWorkspaceId}/own-resources`,
      { headers: { cookie: human.cookie } },
    );
    expect(listed.status).toBe(200);
    const body = (await listed.json()) as {
      resources: Array<{
        resourceKind: string;
        resourceId: string;
        name: string;
        provider: string | null;
        workspaces: Array<{ workspaceId: string; current: boolean; on: boolean }>;
      }>;
    };
    expect(
      body.resources.map(({ resourceKind, resourceId, name, provider }) => ({
        resourceKind,
        resourceId,
        name,
        provider,
      })),
    ).toEqual([
      {
        resourceKind: "connection",
        resourceId: linear,
        name: "linear.app",
        provider: "linear.app",
      },
      { resourceKind: "connection", resourceId: notion, name: "notion.so", provider: "notion.so" },
    ]);
    expect(
      body.resources[0]!.workspaces.map(({ workspaceId, current, on }) => ({
        workspaceId,
        current,
        on,
      })),
    ).toEqual([
      { workspaceId: human.personalWorkspaceId, current: false, on: true },
      { workspaceId: human.legacyWorkspaceId, current: true, on: true },
    ]);

    // A removed login isn't listed anymore.
    await shared!.admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${human.accountId}, true),
        set_config('opengeni.workspace_id', ${human.legacyWorkspaceId}, true),
        set_config('opengeni.subject_id', ${human.subjectId}, true)`;
      await tx`update connections set status = 'revoked' where id = ${notion}`;
    });
    const afterRemove = await app.request(
      `http://x/v1/workspaces/${human.legacyWorkspaceId}/own-resources`,
      { headers: { cookie: human.cookie } },
    );
    expect(afterRemove.status).toBe(200);
    expect(
      ((await afterRemove.json()) as { resources: Array<{ resourceId: string }> }).resources.map(
        (resource) => resource.resourceId,
      ),
    ).toEqual([linear]);

    // Someone else's list never shows yours.
    const theirs = await app.request(
      `http://x/v1/workspaces/${other.personalWorkspaceId}/own-resources`,
      { headers: { cookie: other.cookie } },
    );
    expect(theirs.status).toBe(200);
    const theirIds = (
      (await theirs.json()) as { resources: Array<{ resourceId: string }> }
    ).resources.map((resource) => resource.resourceId);
    expect(theirIds).not.toContain(linear);
    expect(theirIds).toHaveLength(1);
    // And you can't ask from a workspace that isn't yours.
    expect(
      (
        await app.request(`http://x/v1/workspaces/${other.personalWorkspaceId}/own-resources`, {
          headers: { cookie: human.cookie },
        })
      ).status,
    ).toBeGreaterThanOrEqual(403);
  }, 180_000);
});
