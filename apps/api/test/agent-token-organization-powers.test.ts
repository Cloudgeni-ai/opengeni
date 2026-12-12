import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  signDelegatedAccessToken,
  WORKSPACE_ADMIN_ROLE_PERMISSIONS,
  type Permission,
} from "@opengeni/contracts";
import {
  acceptOrganizationInvitation,
  claimSessionWorkForAttempt,
  createDb,
  createManagedOrganization,
  createOrganizationApiKey,
  createOrganizationInvitation,
  createSession,
  createWorkspace,
  getSession,
  initializeSessionStartAtomically,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";

/* An agent's token never exercises an organization power beyond what the
   person who started its turn holds in the organization right now, whatever
   its chat's permissions say. A Workspace admin who isn't the owner can give
   a chat `api_keys:manage` (it means the workspace's own keys), and chats
   made before the creation check may carry more; their agents still get no
   control over the organization's keys, billing or members. The owner's
   agents are unchanged, and a token narrowed below its chat can't hand a
   child back what it lacks. */

const SECRET = "agent-token-organization-powers-secret";
const ORGANIZATION_POWERS: Permission[] = [
  "account:read",
  "account:admin",
  "api_keys:manage",
  "members:manage",
  "usage_allowances:manage",
  "billing:read",
  "billing:manage",
];
const CHAT_PERMISSIONS: Permission[] = [
  "sessions:create",
  "sessions:read",
  "sessions:control",
  "workspace:read",
  ...ORGANIZATION_POWERS,
];

let shared: SharedTestDatabase;
let client: DbClient;

setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("agent-token-organization-powers");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

function settings() {
  return testSettings({
    databaseUrl: shared.adminUrl,
    productAccessMode: "managed",
    delegationSecret: SECRET,
    sandboxBackend: "none",
  });
}

function app() {
  const noop = async () => undefined;
  return createApp({
    settings: settings(),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
    } as never,
  });
}

type Attempt = {
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
};

/** An organization with an owner, an organization admin, and an ordinary member
 *  who is Workspace admin in the shared workspace Team. */
async function organization() {
  const suffix = crypto.randomUUID();
  const owner = `user:owner-${suffix}`;
  const admin = `user:admin-${suffix}`;
  const member = `user:member-${suffix}`;
  for (const subjectId of [owner, admin, member]) {
    await shared.admin`
      insert into auth_users (id, name, email, email_verified)
      values (${subjectId.slice(5)}, 'Test person', ${`${subjectId.slice(5)}@example.test`}, true)`;
  }
  const created = await createManagedOrganization(client.db, {
    subjectId: owner,
    subjectLabel: `${owner.slice(5)}@example.test`,
    name: "Acme Robotics",
    operationId: crypto.randomUUID(),
  });
  const organizationId = created.organization.id;
  const team = await createWorkspace(client.db, { accountId: organizationId, name: "Team" });
  for (const [subjectId, role] of [
    [admin, "admin"],
    [member, "member"],
  ] as const) {
    const invitation = await createOrganizationInvitation(client.db, {
      organizationId,
      actorSubjectId: owner,
      operationId: crypto.randomUUID(),
      targetSubjectId: subjectId,
      targetEmail: `${subjectId.slice(5)}@example.test`,
      role,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await acceptOrganizationInvitation(client.db, {
      organizationId,
      actorSubjectId: subjectId,
      operationId: crypto.randomUUID(),
      invitationId: invitation.id,
      expectedRevision: invitation.revision,
    });
  }
  for (const subjectId of [owner, admin, member]) {
    await shared.admin`
      insert into workspace_memberships (
        account_id, workspace_id, subject_id, subject_label, role, permissions
      ) values (
        ${organizationId}, ${team.id}, ${subjectId}, ${subjectId}, 'admin',
        ${shared.admin.json([...WORKSPACE_ADMIN_ROLE_PERMISSIONS])}
      ) on conflict (workspace_id, subject_id) do update set permissions = excluded.permissions`;
  }
  // The owner's production key, which no one else's agent may touch.
  const ownerKey = await createOrganizationApiKey(client.db, {
    accountId: organizationId,
    name: "Production integration",
    prefix: `og_${suffix.slice(0, 8)}`,
    keyHash: suffix.replaceAll("-", "").padEnd(64, "0"),
    permissions: ["account:read", "account:admin", "api_keys:manage", "workspace:read"],
  });
  return { organizationId, workspaceId: team.id, owner, admin, member, ownerKey };
}

/**
 * A chat started by `subjectId`, carrying `permissions`, with a live turn.
 * `service` records it the way a key caller's asserted service name is.
 */
async function chatTurn(
  scope: { organizationId: string; workspaceId: string },
  subjectId: string,
  permissions: Permission[],
  kind: "subject" | "service" = "subject",
): Promise<Attempt> {
  const session = await createSession(client.db, {
    accountId: scope.organizationId,
    workspaceId: scope.workspaceId,
    initialMessage: "Tidy up the organization",
    resources: [],
    tools: [],
    metadata: {},
    model: settings().openaiModel,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    firstPartyMcpTools: ["session_create"],
    firstPartyMcpPermissions: permissions,
    createdBy: { kind, subjectId, label: subjectId },
    createdByContext: {},
  });
  const started = await initializeSessionStartAtomically(client.db, {
    accountId: scope.organizationId,
    workspaceId: scope.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  if (!started.turn) throw new Error("test session did not create an initial turn");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("test attempt was not claimed");
  return {
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
}

/** The token the worker signs for that turn's agent. */
async function agentToken(
  scope: { organizationId: string; workspaceId: string },
  attempt: Attempt,
  permissions: Permission[],
): Promise<Record<string, string>> {
  const token = await signDelegatedAccessToken(SECRET, {
    accountId: scope.organizationId,
    workspaceId: scope.workspaceId,
    subjectId: "worker:first-party-mcp",
    permissions,
    principalKind: "agent_attempt",
    sessionId: attempt.sessionId,
    turnId: attempt.turnId,
    attemptId: attempt.attemptId,
    executionGeneration: attempt.executionGeneration,
    firstPartyMcpTools: ["session_create"],
    exp: Math.floor(Date.now() / 1000) + 3_600,
  });
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}

describe("agent tokens exercise organization powers only as far as the turn's initiator holds them", () => {
  test("a non-owner's agent gets no control over the organization's keys, billing or members", async () => {
    const server = app();
    const org = await organization();
    for (const person of [org.member, org.admin]) {
      const headers = await agentToken(
        org,
        await chatTurn(org, person, CHAT_PERMISSIONS),
        CHAT_PERMISSIONS,
      );
      const keys = `/v1/organizations/${org.organizationId}/api-keys`;
      // It can't list, revoke or mint organization keys.
      const listed = await server.request(keys, { headers });
      expect(listed.status).toBe(403);
      // The refusal says why, since the chat still lists the permission.
      expect(await listed.text()).toContain("whoever started its turn doesn't hold it");
      expect(
        (await server.request(`${keys}/${org.ownerKey.id}`, { method: "DELETE", headers })).status,
      ).toBe(403);
      expect(
        (
          await server.request(keys, {
            method: "POST",
            headers,
            body: JSON.stringify({ name: "Agent key", access: "full" }),
          })
        ).status,
      ).toBe(403);
      // Nor change billing.
      expect(
        (
          await server.request("/v1/billing/alerts", {
            method: "PUT",
            headers,
            body: JSON.stringify({ accountId: org.organizationId, lowBalanceThresholdMicros: 0 }),
          })
        ).status,
      ).toBe(403);
      // What the token shows matches: only the initiator's own organization powers.
      const access = (await (await server.request("/v1/access/me", { headers })).json()) as {
        accountGrants: Array<{ accountId: string; permissions: Permission[] }>;
        workspaceGrants: Array<{ permissions: Permission[] }>;
      };
      const organizationPermissions = access.accountGrants.find(
        (grant) => grant.accountId === org.organizationId,
      )!.permissions;
      expect(organizationPermissions).not.toContain("account:admin");
      expect(organizationPermissions).not.toContain("api_keys:manage");
      expect(organizationPermissions).not.toContain("billing:manage");
      expect(organizationPermissions).not.toContain("usage_allowances:manage");
      expect(organizationPermissions).toContain("account:read");
      expect(organizationPermissions.includes("members:manage")).toBe(person === org.admin);
      expect(organizationPermissions.includes("billing:read")).toBe(person === org.admin);
      // Workspace powers in its own workspace are untouched.
      expect(access.workspaceGrants[0]!.permissions).toContain("api_keys:manage");
      expect(access.workspaceGrants[0]!.permissions).toContain("members:manage");
      expect(access.workspaceGrants[0]!.permissions).not.toContain("account:admin");
    }
    // The owner's key survived.
    const [row] = await shared.admin<{ revoked_at: Date | null }[]>`
      select revoked_at from api_keys where id = ${org.ownerKey.id}`;
    expect(row!.revoked_at).toBeNull();
  });

  test("the owner's agent keeps every organization power", async () => {
    const server = app();
    const org = await organization();
    const headers = await agentToken(
      org,
      await chatTurn(org, org.owner, CHAT_PERMISSIONS),
      CHAT_PERMISSIONS,
    );
    const keys = `/v1/organizations/${org.organizationId}/api-keys`;
    expect((await server.request(keys, { headers })).status).toBe(200);
    const minted = await server.request(keys, {
      method: "POST",
      headers,
      body: JSON.stringify({ name: "Agent key", access: "full" }),
    });
    expect(minted.status).toBe(201);
    const access = (await (await server.request("/v1/access/me", { headers })).json()) as {
      accountGrants: Array<{ accountId: string; permissions: Permission[] }>;
    };
    expect(
      access.accountGrants.find((grant) => grant.accountId === org.organizationId)!.permissions,
    ).toEqual(expect.arrayContaining(ORGANIZATION_POWERS));
  });

  test("a token from a finished turn exercises no organization power", async () => {
    const server = app();
    const org = await organization();
    const attempt = await chatTurn(org, org.owner, CHAT_PERMISSIONS);
    const headers = await agentToken(
      org,
      { ...attempt, turnId: crypto.randomUUID() },
      CHAT_PERMISSIONS,
    );
    expect(
      (await server.request(`/v1/organizations/${org.organizationId}/api-keys`, { headers }))
        .status,
    ).toBe(403);
  });

  test("a key-started or service-named turn never counts as the person or key it names", async () => {
    const server = app();
    const org = await organization();
    for (const spoofed of [org.owner, `api_key:${org.ownerKey.id}`]) {
      const headers = await agentToken(
        org,
        await chatTurn(org, spoofed, CHAT_PERMISSIONS, "service"),
        CHAT_PERMISSIONS,
      );
      const keys = `/v1/organizations/${org.organizationId}/api-keys`;
      expect((await server.request(keys, { headers })).status).toBe(403);
      expect(
        (await server.request(`${keys}/${org.ownerKey.id}`, { method: "DELETE", headers })).status,
      ).toBe(403);
    }
  });

  test("a token narrowed below its chat can't give a child what it lacks", async () => {
    const server = app();
    const org = await organization();
    // The owner's chat may administer the organization; this turn's token
    // doesn't carry account:admin, though its workspace:admin would cover it.
    const chat: Permission[] = [...CHAT_PERMISSIONS, "workspace:admin"];
    const narrowed = chat.filter((permission) => permission !== "account:admin");
    const headers = await agentToken(org, await chatTurn(org, org.owner, chat), narrowed);
    const child = (firstPartyMcpPermissions?: Permission[]) =>
      server.request(`/v1/workspaces/${org.workspaceId}/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          initialMessage: "child",
          resources: [],
          ...(firstPartyMcpPermissions ? { firstPartyMcpPermissions } : {}),
        }),
      });
    const regained = await child(["sessions:read", "account:admin"]);
    expect(regained.status).toBe(403);
    expect(await regained.text()).toContain("account:admin");
    // What the token does carry still passes to the child.
    expect((await child(["sessions:read", "api_keys:manage"])).status).toBe(202);
    // Omitting the list inherits the chat's set without what the token lacks.
    const inherited = await child();
    expect(inherited.status).toBe(202);
    const { id } = (await inherited.json()) as { id: string };
    const stored = await getSession(client.db, org.workspaceId, id);
    expect(stored?.firstPartyMcpPermissions).toContain("api_keys:manage");
    expect(stored?.firstPartyMcpPermissions).not.toContain("account:admin");
  });
});
