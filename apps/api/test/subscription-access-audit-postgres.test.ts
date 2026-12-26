import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes, randomUUID } from "node:crypto";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { organizationAccessPresetPermissions, type AccessGrant } from "@opengeni/contracts";
import {
  claimSessionWorkForAttempt,
  connectSubscriptionCoreClaudeConnection,
  connectSubscriptionCoreCodexConnection,
  createDb,
  createManagedOrganization,
  createSession,
  encryptEnvironmentValue,
  grantSessionAdminAccess,
  recordTurnAppActionGrant,
  setSubscriptionCoreCodexAllocator,
  submitHumanPromptInTransaction,
  updateSubscriptionCoreCodexModelConnectionAccess,
  withRlsContext,
  withWorkspaceSubjectSessionActivityRls,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { sql } from "drizzle-orm";
import { createApp } from "../src/app";
import {
  createSessionAdminReach,
  registerSessionAdminAccessTools,
} from "../src/mcp/session-admin-access-tools";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";

/* Every change to who may use a subscription account, and every on/off switch,
   writes one audit_events row naming who did it, the account, the workspace,
   what it was before and after, and the session when an agent did it. A save
   that changes nothing, or is refused, writes none. Through the real app and
   PostgreSQL. */

setDefaultTimeout(120_000);
const origin = "http://opengeni.test";
const encryptionKey = randomBytes(32);
const ACCOUNT_LABEL = "Team Codex label";
const ACCOUNT_EMAIL = "payer@example.test";
const PRIVATE_MARKERS = [
  "access-secret",
  "refresh-secret",
  "id-secret",
  ACCOUNT_LABEL,
  ACCOUNT_EMAIL,
];
const ACCESS_CHANGED = "subscription_connection.access_changed";
const ENABLED_CHANGED = "subscription_connection.enabled_changed";
let shared: SharedTestDatabase;
let client: DbClient;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("subscription-access-audit");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
  app = createApp({
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "subscription-access-audit-secret-32-bytes",
      publicBaseUrl: origin,
      environmentsEncryptionKey: encryptionKey.toString("base64"),
      codexSubscriptionEnabled: true,
      claudeSubscriptionEnabled: true,
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {} as never,
  });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

type Person = {
  cookie: string;
  subjectId: string;
  organizationId: string;
  workspaceId: string;
  workspaceAccountId: string;
};

function browser(cookie: string): Record<string, string> {
  return { cookie, origin, "sec-fetch-site": "same-origin", "content-type": "application/json" };
}

/** A person signed in to the app, who owns their own organization. */
async function signedInPerson(): Promise<Person> {
  const email = `access-audit-${randomUUID()}@example.test`;
  const password = "password1234";
  await app.request("/v1/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Ada Admin", email, password }),
  });
  await settleDeferredManagedAuthEmails();
  await shared.admin`update auth_users set email_verified = true where email = ${email}`;
  const signin = await app.request("/v1/auth/sign-in/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password, rememberMe: true }),
  });
  const setCookie = signin.headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="));
  if (!setCookie) throw new Error("sign-in did not set a session cookie");
  const cookie = setCookie.split(";", 1)[0]!;
  const [authUser] = await shared.admin<
    { id: string }[]
  >`select id from auth_users where email = ${email}`;
  await createManagedOrganization(client.db, {
    subjectId: `user:${authUser!.id}`,
    subjectLabel: email,
    name: "Audit Org",
    operationId: randomUUID(),
  });
  const me = await app.request("/v1/access/me", { headers: { cookie } });
  expect(me.status).toBe(200);
  const access = (await me.json()) as {
    subjectId: string;
    accountGrants: Array<{ accountId: string }>;
    workspaceGrants: Array<{ workspaceId: string }>;
  };
  const workspaceId = access.workspaceGrants[0]!.workspaceId;
  const [workspace] = await shared.admin<
    { account_id: string }[]
  >`select account_id from workspaces where id = ${workspaceId}`;
  return {
    cookie,
    subjectId: access.subjectId,
    organizationId: access.accountGrants[0]!.accountId,
    workspaceId,
    workspaceAccountId: workspace!.account_id,
  };
}

async function connectCodex(
  person: Person,
  scope: { accountId: string; workspaceId: string | null },
): Promise<string> {
  const providerAccountId = `audit-${randomUUID()}`;
  const result = await connectSubscriptionCoreCodexConnection(client.db, {
    ...scope,
    subjectId: person.subjectId,
    credentialEncrypted: encryptEnvironmentValue(
      encryptionKey,
      JSON.stringify({
        access_token: "access-secret",
        refresh_token: "refresh-secret",
        id_token: "id-secret",
      }),
    ),
    chatgptAccountId: providerAccountId,
    providerAccountId,
    providerSubjectId: `fixture:${randomUUID()}`,
    scopes: null,
    planType: "pro",
    isFedramp: false,
    expiresAt: new Date(Date.now() + 60 * 60_000),
    lastRefreshAt: new Date(),
    accountEmail: ACCOUNT_EMAIL,
    label: ACCOUNT_LABEL,
    connectedBySubjectId: person.subjectId,
  });
  if (result.kind !== "connected") throw new Error(`codex fixture refused: ${result.reason}`);
  return result.id;
}

async function connectClaude(
  person: Person,
  scope: { accountId: string; workspaceId: string | null },
): Promise<string> {
  const accountUuid = randomUUID();
  const result = await connectSubscriptionCoreClaudeConnection(client.db, {
    ...scope,
    subjectId: person.subjectId,
    encryptionKey,
    credential: {
      version: 1,
      token: "sk-ant-oat01-access-secret",
      identity: { accountUuid, deviceId: "d".repeat(64) },
      oauth: {
        refreshToken: "refresh-secret",
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        scopes: ["user:inference", "user:profile"],
      },
    },
    providerAccountId: accountUuid,
    accountEmail: ACCOUNT_EMAIL,
    planType: "claude_max",
    label: ACCOUNT_LABEL,
    connectedBySubjectId: person.subjectId,
  });
  if (result.kind !== "connected") throw new Error(`claude fixture refused: ${result.reason}`);
  return result.id;
}

/** A shared (non-personal) workspace of the person's organization. */
async function sharedWorkspace(person: Person): Promise<string> {
  const created = await app.request(`/v1/organizations/${person.organizationId}/workspaces`, {
    method: "POST",
    headers: browser(person.cookie),
    body: JSON.stringify({ name: "Shared audit workspace", operationId: randomUUID() }),
  });
  expect(created.status, await created.clone().text()).toBe(201);
  return ((await created.json()) as { id: string }).id;
}

type AuditRow = {
  account_id: string | null;
  workspace_id: string | null;
  subject_id: string | null;
  action: string;
  target_type: string | null;
  metadata: Record<string, unknown>;
};

async function auditRows(connectionId: string): Promise<AuditRow[]> {
  const rows = await shared.admin<AuditRow[]>`
    select account_id, workspace_id, subject_id, action, target_type, metadata
    from audit_events
    where target_id = ${connectionId} and action in (${ACCESS_CHANGED}, ${ENABLED_CHANGED})
    order by occurred_at`;
  for (const row of rows) {
    const serialized = JSON.stringify(row);
    for (const marker of PRIVATE_MARKERS) expect(serialized).not.toContain(marker);
  }
  return [...rows];
}

type Policy = {
  allowedModels: string[] | null;
  allowedWorkspaces: string[] | null;
  allowPersonalWorkspaces: boolean;
  allowedPeople?: string[] | null;
  sharePersonal?: true;
  moveToOrganization?: true;
  version: number;
};

function accessPath(scope: { workspaceId: string } | { organizationId: string }, id: string) {
  return "workspaceId" in scope
    ? `/v1/workspaces/${scope.workspaceId}/model-connections/codex/${id}/access`
    : `/v1/organizations/${scope.organizationId}/model-connections/codex/${id}/access`;
}

async function saveAccess(
  person: Person,
  scope: { workspaceId: string } | { organizationId: string },
  connectionId: string,
  policy: Policy,
): Promise<number> {
  const response = await app.request(accessPath(scope, connectionId), {
    method: "PUT",
    headers: browser(person.cookie),
    body: JSON.stringify(policy),
  });
  return response.status;
}

async function switchAccount(
  person: Person,
  scope: { workspaceId: string } | { organizationId: string },
  connectionId: string,
  body: { enabled: boolean; expectedVersion: number },
): Promise<number> {
  const base =
    "workspaceId" in scope
      ? `/v1/workspaces/${scope.workspaceId}`
      : `/v1/organizations/${scope.organizationId}`;
  const response = await app.request(`${base}/codex/accounts/${connectionId}/allocator`, {
    method: "PATCH",
    headers: browser(person.cookie),
    body: JSON.stringify(body),
  });
  return response.status;
}

const MODEL = "codex/gpt-5.5";
const everyone = {
  allowedModels: null,
  allowedWorkspaces: null,
  allowPersonalWorkspaces: true,
} as const;

describe("changes to who may use a subscription account are audited", () => {
  test("a workspace giving its account to another one, and that one removing it", async () => {
    const person = await signedInPerson();
    const owning = await sharedWorkspace(person);
    const other = await sharedWorkspace(person);
    const id = await connectCodex(person, {
      accountId: person.organizationId,
      workspaceId: owning,
    });
    const both = [owning, other].sort();
    const shareWithBoth = { ...everyone, allowPersonalWorkspaces: false, allowedWorkspaces: both };

    expect(
      await saveAccess(person, { workspaceId: owning }, id, { ...shareWithBoth, version: 1 }),
    ).toBe(200);
    const rows = await auditRows(id);
    expect(rows).toEqual([
      {
        account_id: person.organizationId,
        workspace_id: owning,
        subject_id: person.subjectId,
        action: ACCESS_CHANGED,
        target_type: "subscription_connection",
        metadata: {
          source: "app",
          principalKind: "human_session",
          scope: "workspace",
          provider: "codex",
          connectionKind: "subscription",
          beforeOwnership: "workspace",
          beforeManagingWorkspace: owning,
          beforeWorkspaces: [owning],
          beforePersonalWorkspaces: false,
          beforeModels: "all",
          afterOwnership: "workspace",
          afterManagingWorkspace: owning,
          afterWorkspaces: both,
          afterPersonalWorkspaces: false,
          afterModels: "all",
          accessVersion: 2,
        },
      },
    ]);

    // The same choice saved again, and a form that is out of date, change nothing.
    expect(
      await saveAccess(person, { workspaceId: owning }, id, { ...shareWithBoth, version: 2 }),
    ).toBe(200);
    expect(
      await saveAccess(person, { workspaceId: owning }, id, {
        ...shareWithBoth,
        allowedModels: [MODEL],
        version: 1,
      }),
    ).toBe(409);
    expect(await auditRows(id)).toHaveLength(1);

    const remove = () =>
      app.request(accessPath({ workspaceId: other }, id), {
        method: "DELETE",
        headers: browser(person.cookie),
      });
    expect((await remove()).status).toBe(204);
    expect((await remove()).status).toBe(404);
    const after = await auditRows(id);
    expect(after).toHaveLength(2);
    // It belongs to the workspace that stopped, which can't see the others served.
    expect(after[1]).toEqual({
      account_id: person.organizationId,
      workspace_id: other,
      subject_id: person.subjectId,
      action: ACCESS_CHANGED,
      target_type: "subscription_connection",
      metadata: {
        source: "app",
        principalKind: "human_session",
        scope: "workspace",
        provider: "codex",
        connectionKind: "subscription",
        removedWorkspace: other,
        managingWorkspace: owning,
      },
    });

    // Row security: each workspace sees its own entry, not the other's.
    const seen = (workspaceId: string) =>
      withRlsContext(client.db, { accountId: person.organizationId, workspaceId }, async (tx) =>
        [
          ...(await tx.execute<{ workspace_id: string }>(
            sql`select workspace_id from audit_events
                where target_id = ${id} and action = ${ACCESS_CHANGED}`,
          )),
        ].map((row) => row.workspace_id),
      );
    expect(await seen(owning)).toEqual([owning]);
    expect(await seen(other)).toEqual([other]);
  });

  test("the organization limiting an account to workspaces, models and people", async () => {
    const person = await signedInPerson();
    const workspaceId = await sharedWorkspace(person);
    const organization = { organizationId: person.organizationId };
    const id = await connectCodex(person, { accountId: person.organizationId, workspaceId: null });
    const [membership] = await shared.admin<{ id: string }[]>`
      select id from organization_memberships
      where account_id = ${person.organizationId} and subject_id = ${person.subjectId}`;
    expect(
      await saveAccess(person, organization, id, {
        allowedModels: [MODEL],
        allowedWorkspaces: [workspaceId],
        allowPersonalWorkspaces: false,
        allowedPeople: null,
        version: 1,
      }),
    ).toBe(200);
    expect(
      await saveAccess(person, organization, id, {
        allowedModels: null,
        allowedWorkspaces: [],
        allowPersonalWorkspaces: false,
        allowedPeople: [membership!.id],
        version: 2,
      }),
    ).toBe(200);
    // Refused: a workspace outside the organization.
    expect(
      await saveAccess(person, organization, id, {
        ...everyone,
        allowPersonalWorkspaces: false,
        allowedWorkspaces: [randomUUID()],
        allowedPeople: null,
        version: 3,
      }),
    ).toBe(422);
    const rows = await auditRows(id);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      account_id: person.organizationId,
      workspace_id: null,
      subject_id: person.subjectId,
      action: ACCESS_CHANGED,
    });
    expect(rows[0]!.metadata).toEqual({
      source: "app",
      principalKind: "human_session",
      scope: "organization",
      provider: "codex",
      connectionKind: "subscription",
      beforeOwnership: "organization",
      beforeWorkspaces: "all",
      beforePersonalWorkspaces: true,
      beforeModels: "all",
      afterOwnership: "organization",
      afterWorkspaces: [workspaceId],
      afterPersonalWorkspaces: false,
      afterModels: [MODEL],
      accessVersion: 2,
    });
    expect(rows[1]!.metadata).toMatchObject({
      beforeWorkspaces: [workspaceId],
      beforeModels: [MODEL],
      afterWorkspaces: [],
      afterPeople: [membership!.id],
      afterModels: "all",
      accessVersion: 3,
    });
    expect(rows[1]!.metadata).not.toHaveProperty("beforePeople");
  });

  test("a key limited to one workspace only changes access that stays in it", async () => {
    const person = await signedInPerson();
    const inside = await sharedWorkspace(person);
    const outside = await sharedWorkspace(person);
    const organization = { organizationId: person.organizationId };
    const permissions = organizationAccessPresetPermissions("full");
    const workspaceScope = { kind: "selected", workspaceIds: [inside] };
    const setting = { preset: "custom", permissions, workspaceScope };
    const makeKey = async (path: string, body: Record<string, unknown>) => {
      const made = await app.request(`/v1/organizations/${person.organizationId}/${path}`, {
        method: "POST",
        headers: browser(person.cookie),
        body: JSON.stringify({ name: "Limited", ...body }),
      });
      expect(made.status, await made.clone().text()).toBe(201);
      return ((await made.json()) as { token: string }).token;
    };
    const save = async (token: string, path: string, policy: Policy) => {
      const response = await app.request(path, {
        method: "PUT",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify(policy),
      });
      return { status: response.status, body: await response.text() };
    };
    const refused = {
      status: 403,
      body: expect.stringContaining("outside the ones this access is limited to"),
    };
    const none = { ...everyone, allowPersonalWorkspaces: false };
    const insideOnly = { ...none, allowedWorkspaces: [inside] };
    const both = { ...none, allowedWorkspaces: [inside, outside] };

    const personal = await makeKey("personal-api-keys", { access: setting });
    const id = await connectCodex(person, { accountId: person.organizationId, workspaceId: null });
    const path = accessPath(organization, id);
    // It serves every workspace now, so narrowing it reaches outside too.
    expect(await save(personal, path, { ...insideOnly, version: 1 })).toEqual(refused);
    expect(await auditRows(id)).toEqual([]);
    // The signed-in owner is not limited.
    expect(await saveAccess(person, organization, id, { ...insideOnly, version: 1 })).toBe(200);
    for (const wider of [none, both, { ...insideOnly, allowPersonalWorkspaces: true }])
      expect(await save(personal, path, { ...wider, version: 2 })).toEqual(refused);
    expect(await auditRows(id)).toHaveLength(1);
    const narrower = { ...insideOnly, allowedModels: [MODEL], version: 2 };
    expect(await save(personal, path, narrower)).toMatchObject({ status: 200 });
    expect(await auditRows(id)).toHaveLength(2);

    // The workspace route refuses the same, for either kind of key.
    const automation = await makeKey("api-keys", { policy: setting });
    const local = await connectCodex(person, {
      accountId: person.organizationId,
      workspaceId: inside,
    });
    const localPath = accessPath({ workspaceId: inside }, local);
    for (const token of [personal, automation])
      expect(await save(token, localPath, { ...both, version: 1 })).toEqual(refused);
    expect(await auditRows(local)).toEqual([]);
    expect(await save(personal, localPath, { ...narrower, version: 1 })).toMatchObject({
      status: 200,
    });

    // Moving an account to the organization counts the workspace that has it now.
    const move = { ...insideOnly, moveToOrganization: true };
    const elsewhere = await connectCodex(person, {
      accountId: person.organizationId,
      workspaceId: outside,
    });
    const elsewherePath = accessPath(organization, elsewhere);
    expect(await save(personal, elsewherePath, { ...move, version: 1 })).toEqual(refused);
    expect(await auditRows(elsewhere)).toEqual([]);
    expect(
      await save(personal, accessPath(organization, local), { ...move, version: 2 }),
    ).toMatchObject({ status: 200 });
    // Sharing the person's own account reaches past the key too.
    const [membership] = await shared.admin<{ personal_workspace_id: string }[]>`
      select personal_workspace_id from organization_memberships
      where account_id = ${person.organizationId} and subject_id = ${person.subjectId}`;
    const own = await connectCodex(person, {
      accountId: person.organizationId,
      workspaceId: membership!.personal_workspace_id,
    });
    expect(
      await save(personal, accessPath(organization, own), {
        ...insideOnly,
        sharePersonal: true,
        version: 1,
      }),
    ).toEqual(refused);
    expect(await auditRows(own)).toEqual([]);
  });

  test("a person sharing their own account, and the organization taking over a workspace's", async () => {
    const person = await signedInPerson();
    const workspaceId = await sharedWorkspace(person);
    const organization = { organizationId: person.organizationId };
    const [membership] = await shared.admin<{ personal_workspace_id: string }[]>`
      select personal_workspace_id from organization_memberships
      where account_id = ${person.organizationId} and subject_id = ${person.subjectId}`;
    const personal = await connectCodex(person, {
      accountId: person.organizationId,
      workspaceId: membership!.personal_workspace_id,
    });
    expect(
      await saveAccess(person, organization, personal, {
        allowedModels: null,
        allowedWorkspaces: [workspaceId],
        allowPersonalWorkspaces: false,
        sharePersonal: true,
        version: 1,
      }),
    ).toBe(200);
    const [shares, ...none] = await auditRows(personal);
    expect(none).toEqual([]);
    expect(shares!.metadata).toMatchObject({
      scope: "organization",
      beforeOwnership: "personal",
      beforeWorkspaces: [],
      beforePersonalWorkspaces: false,
      afterOwnership: "organization",
      afterWorkspaces: [workspaceId],
    });

    const local = await connectCodex(person, { accountId: person.organizationId, workspaceId });
    expect(
      await saveAccess(person, organization, local, {
        ...everyone,
        allowedPeople: null,
        moveToOrganization: true,
        version: 1,
      }),
    ).toBe(200);
    const [moved] = await auditRows(local);
    expect(moved!.workspace_id).toBeNull();
    expect(moved!.metadata).toMatchObject({
      beforeOwnership: "workspace",
      beforeManagingWorkspace: workspaceId,
      beforeWorkspaces: [workspaceId],
      afterOwnership: "organization",
      afterWorkspaces: "all",
      afterPersonalWorkspaces: true,
    });
    expect(moved!.metadata).not.toHaveProperty("afterManagingWorkspace");
  });

  test("turning an account on or off, in a workspace, the organization and for oneself", async () => {
    const person = await signedInPerson();
    const workspaceId = await sharedWorkspace(person);
    const [membership] = await shared.admin<{ personal_workspace_id: string }[]>`
      select personal_workspace_id from organization_memberships
      where account_id = ${person.organizationId} and subject_id = ${person.subjectId}`;
    const personalWorkspaceId = membership!.personal_workspace_id;
    for (const [connectedIn, scope, ownership] of [
      [workspaceId, { workspaceId }, "shared"],
      [null, { organizationId: person.organizationId }, "shared"],
      [personalWorkspaceId, { workspaceId: personalWorkspaceId }, "personal"],
    ] as const) {
      const id = await connectCodex(person, {
        accountId: person.organizationId,
        workspaceId: connectedIn,
      });
      expect(await switchAccount(person, scope, id, { enabled: false, expectedVersion: 1 })).toBe(
        200,
      );
      // Already off, and a stale switch: nothing changes.
      expect(await switchAccount(person, scope, id, { enabled: false, expectedVersion: 1 })).toBe(
        200,
      );
      expect(await switchAccount(person, scope, id, { enabled: true, expectedVersion: 1 })).toBe(
        409,
      );
      expect(await switchAccount(person, scope, id, { enabled: true, expectedVersion: 2 })).toBe(
        200,
      );
      const rows = await auditRows(id);
      expect(rows.map((row) => row.action)).toEqual([ENABLED_CHANGED, ENABLED_CHANGED]);
      expect(rows[0]).toMatchObject({ workspace_id: connectedIn, subject_id: person.subjectId });
      expect(rows[0]!.metadata).toEqual({
        source: "app",
        principalKind: "human_session",
        scope: connectedIn === null ? "organization" : "workspace",
        provider: "codex",
        connectionKind: "subscription",
        ownership,
        beforeEnabled: true,
        afterEnabled: false,
        allocatorVersion: 2,
      });
      expect(rows[1]!.metadata).toMatchObject({ beforeEnabled: false, afterEnabled: true });
    }
  });

  test("a Claude account's changes are recorded the same way", async () => {
    const person = await signedInPerson();
    const workspaceId = await sharedWorkspace(person);
    const { organizationId } = person;
    const send = async (method: string, path: string, body: unknown) => {
      const response = await app.request(path, {
        method,
        headers: browser(person.cookie),
        body: JSON.stringify(body),
      });
      expect(response.status, await response.clone().text()).toBe(200);
    };
    for (const connectedIn of [workspaceId, null]) {
      const base =
        connectedIn === null
          ? `/v1/organizations/${organizationId}`
          : `/v1/workspaces/${connectedIn}`;
      const id = await connectClaude(person, {
        accountId: organizationId,
        workspaceId: connectedIn,
      });
      await send("PATCH", `${base}/claude/accounts/${id}/allocator`, {
        enabled: false,
        expectedVersion: 1,
      });
      await send("PUT", `${base}/model-connections/claude_subscription/${id}/access`, {
        allowedModels: [],
        allowedWorkspaces: [workspaceId],
        allowPersonalWorkspaces: false,
        version: 1,
      });
      const rows = await auditRows(id);
      expect(rows.map((row) => row.action)).toEqual([ENABLED_CHANGED, ACCESS_CHANGED]);
      for (const row of rows)
        expect(row).toMatchObject({
          account_id: organizationId,
          workspace_id: connectedIn,
          subject_id: person.subjectId,
          metadata: { source: "app", provider: "claude" },
        });
      expect(rows[1]!.metadata).toMatchObject({ beforeModels: "all", afterModels: [] });
    }
  });

  test("an agent acting for a person is recorded with its session, turn and attempt", async () => {
    const person = await signedInPerson();
    const workspaceId = await sharedWorkspace(person);
    const organizationId = person.organizationId;
    const id = await connectCodex(person, { accountId: organizationId, workspaceId: null });
    const session = await createSession(client.db, {
      accountId: organizationId,
      workspaceId,
      initialMessage: "tidy up accounts",
      resources: [],
      metadata: {},
      model: "gpt-test",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: person.subjectId },
      subjectId: person.subjectId,
      visibility: "workspace_shared",
    });
    await withWorkspaceSubjectSessionActivityRls(
      client.db,
      workspaceId,
      person.subjectId,
      (scoped) =>
        scoped.transaction((tx) =>
          submitHumanPromptInTransaction(tx as unknown as typeof scoped, {
            accountId: organizationId,
            workspaceId,
            sessionId: session.id,
            subjectId: person.subjectId,
            actor: { type: "human", subjectId: person.subjectId },
            operationKey: `send-${randomUUID()}`,
            delivery: "send",
            text: "only let this workspace use the account",
            resources: [],
            reasoningEffortFallback: "low",
            source: "user",
            captureTurnAuthority: async (captureTx: Database, capturedTurnId: string) =>
              await recordTurnAppActionGrant(captureTx, {
                accountId: organizationId,
                workspaceId,
                turnId: capturedTurnId,
                grant: {
                  subjectId: person.subjectId,
                  changes: "confirm",
                  permissions: ["workspace:admin"],
                },
              }),
          }),
        ),
    );
    const attemptId = randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: randomUUID(),
      attemptId,
      dispatchId: randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("test attempt was not claimed");
    const turnId = claimed.turn.id;
    await shared.admin`
      insert into organization_agent_admin_access (account_id, session_admin_access_allowed)
      values (${organizationId}::uuid, true)
      on conflict (account_id) do update set session_admin_access_allowed = true`;
    await grantSessionAdminAccess(client.db, {
      organizationId,
      workspaceId,
      sessionId: session.id,
      actorSubjectId: person.subjectId,
      durationHours: 1,
    });
    type Handler = (args: Record<string, unknown>) => Promise<CallToolResult>;
    const handlers = new Map<string, Handler>();
    const grant = {
      accountId: organizationId,
      workspaceId,
      principalKind: "agent_attempt",
      metadata: { attemptId },
    } as unknown as AccessGrant;
    registerSessionAdminAccessTools({
      server: {
        registerTool: (name: string, _config: unknown, handler: Handler) => {
          handlers.set(name, handler);
        },
      } as never,
      db: client.db,
      grant,
      sessionId: session.id,
      attempt: { turnId, attemptId },
      reach: createSessionAdminReach({
        db: client.db,
        grant,
        sessionId: session.id,
        turnId,
        attemptId: crypto.randomUUID(),
        inWorkspaceOnly: false,
        access: { origin, dispatch: async (request) => await app.fetch(request) },
        authorize: async () => undefined,
      }),
    });
    const call = async (args: Record<string, unknown>) => {
      const result = await handlers.get("admin_action_call")!({ query: {}, ...args });
      const text = (result.content[0] as { text: string }).text;
      expect(text).toContain('"status":200');
    };
    await call({
      id: "PUT /v1/organizations/:scopeId/model-connections/:kind/:connectionId/access",
      pathParameters: { scopeId: organizationId, kind: "codex", connectionId: id },
      body: {
        allowedModels: null,
        allowedWorkspaces: [workspaceId],
        allowPersonalWorkspaces: false,
        allowedPeople: null,
        version: 1,
      },
    });
    await call({
      id: "PATCH /v1/organizations/:organizationId/codex/accounts/:accountId/allocator",
      pathParameters: { organizationId, accountId: id },
      body: { enabled: false, expectedVersion: 1 },
    });
    const rows = await auditRows(id);
    expect(rows.map((row) => row.action)).toEqual([ACCESS_CHANGED, ENABLED_CHANGED]);
    for (const row of rows)
      expect(row).toMatchObject({
        subject_id: person.subjectId,
        metadata: {
          source: "agent",
          principalKind: "agent_attempt",
          via: "session_admin_access",
          sessionId: session.id,
          turnId,
          attemptId,
        },
      });
  });

  test("a change whose entry can't be written is rolled back", async () => {
    const person = await signedInPerson();
    const workspaceId = await sharedWorkspace(person);
    const id = await connectCodex(person, { accountId: person.organizationId, workspaceId: null });
    const scope = {
      accountId: person.organizationId,
      workspaceId: null,
      subjectId: person.subjectId,
      connectionId: id,
    };
    // An actor the audit writer refuses.
    const audit = { subjectId: " ", source: "app", principalKind: "human_session" } as const;
    await expect(
      updateSubscriptionCoreCodexModelConnectionAccess(
        client.db,
        { ...scope, kind: "codex" },
        {
          allowedModels: null,
          allowedWorkspaces: [workspaceId],
          allowPersonalWorkspaces: false,
          version: 1,
        },
        { audit },
      ),
    ).rejects.toThrow("audit requires an acting subject");
    await expect(
      setSubscriptionCoreCodexAllocator(client.db, {
        ...scope,
        enabled: false,
        expectedVersion: 1,
        audit,
      }),
    ).rejects.toThrow("audit requires an acting subject");
    const [row] = await shared.admin`
      select scope_kind, access_version::int as access_version, allocator_enabled
      from subscription_connections where id = ${id}`;
    expect({ ...row }).toEqual({
      scope_kind: "organization",
      access_version: 1,
      allocator_enabled: true,
    });
    expect(await auditRows(id)).toEqual([]);
  });
});
