import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import {
  bootstrapWorkspace,
  createDb,
  nestedPostgresSqlState,
  openPrivateSessionCreateCapability,
  withWorkspaceSubjectRls,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { registerSessionRoutes } from "../src/routes/sessions";

// A self-hosted install with the chart's default local access
// (OPENGENI_PRODUCT_ACCESS_MODE=local, no sign-in) has one built-in person,
// `dev`. That person can start Only me chats like a signed-in person on a
// managed install; agents and delegated bearers still cannot, and the database
// admits `dev` only in the local install's own organization.

const SECRET = "local-private-sessions-test-secret";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let local: { accountId: string; workspaceId: string } | null = null;

function localApp(): Hono {
  const noop = async () => undefined;
  const app = new Hono();
  registerSessionRoutes(app, {
    // The single-node profile's access settings.
    settings: testSettings({
      productAccessMode: "local",
      environment: "single-node",
      delegationSecret: SECRET,
      sandboxBackend: "none",
    }),
    db: client!.db,
    bus: new MemoryEventBus(),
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
    managedAuth: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
  } as unknown as ApiRouteDeps);
  return app;
}

function createSession(app: Hono, headers: Record<string, string> = {}, visibility = "private") {
  return app.request(`/v1/workspaces/${local!.workspaceId}/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ initialMessage: "Only for me", resources: [], visibility }),
  });
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-local-private-sessions");
  if (!shared) {
    if (requireRealDatabase) throw new Error("local private session tests require PostgreSQL");
    return;
  }
  client = createDb(shared.appUrl);
  // What the local access bootstrap creates on the first request.
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "opengeni:local",
    accountExternalId: "default",
    accountName: "Local",
    workspaceExternalSource: "opengeni:local",
    workspaceExternalId: "default",
    workspaceName: "Local",
    subjectId: "dev",
    subjectLabel: "Local dev",
  });
  local = { accountId: access.defaultAccountId!, workspaceId: access.defaultWorkspaceId! };
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

describe("Only me chats on a local-access install", () => {
  test("the local person is offered Only me and creates a private chat it owns", async () => {
    if (!client || !local) return;
    const app = localApp();
    const capabilities = await app.request(
      `/v1/workspaces/${local.workspaceId}/session-tenancy/capabilities`,
    );
    expect(capabilities.status).toBe(200);
    expect(await capabilities.json()).toMatchObject({
      activated: true,
      canCreatePrivate: true,
      reason: "available",
    });

    const created = await createSession(app);
    expect(created.status).toBe(202);
    const session = (await created.json()) as { id: string };
    const [row] = await shared!.admin<
      Array<{ visibility: string; ownerSubjectId: string | null; ownerMembership: boolean }>
    >`select visibility, owner_subject_id as "ownerSubjectId",
        owner_organization_membership_id is not null as "ownerMembership"
      from sessions where id = ${session.id}::uuid`;
    expect(row).toEqual({
      visibility: "user_private",
      ownerSubjectId: "dev",
      ownerMembership: true,
    });

    const read = await app.request(`/v1/workspaces/${local.workspaceId}/sessions/${session.id}`);
    expect(read.status).toBe(200);
  });

  test("a delegated bearer naming `dev` cannot create an Only me chat", async () => {
    if (!client || !local) return;
    const token = await signDelegatedAccessToken(SECRET, {
      ...local,
      subjectId: "dev",
      principalKind: "human_session",
      permissions: ["sessions:read", "sessions:create"],
      exp: Math.floor(Date.now() / 1000) + 3_600,
    });
    const headers = { authorization: `Bearer ${token}` };
    expect((await createSession(localApp(), headers)).status).toBe(403);
    // The bearer itself is valid: it starts a Workspace chat.
    expect((await createSession(localApp(), headers, "workspace")).status).toBe(202);
  });

  test("the database admits `dev` only in the local install's organization", async () => {
    if (!client || !local) return;
    const open = () =>
      withWorkspaceSubjectRls(client!.db, local!.workspaceId, "dev", (tx) =>
        openPrivateSessionCreateCapability(tx, {
          ...local!,
          sessionId: crypto.randomUUID(),
          actorSubjectId: "dev",
        }),
      );
    expect((await open()).ownerMembershipId).toBeString();
    // The same membership and workspace access in any other organization,
    // such as one on a hosted install, is not the built-in local person.
    await shared!.admin`update managed_accounts set external_id = 'not-default'
      where id = ${local.accountId}::uuid`;
    try {
      let state: string | null = null;
      try {
        await open();
      } catch (error) {
        state = nestedPostgresSqlState(error);
      }
      expect(state).toBe("42501");
    } finally {
      await shared!.admin`update managed_accounts set external_id = 'default'
        where id = ${local.accountId}::uuid`;
    }
  });
});
