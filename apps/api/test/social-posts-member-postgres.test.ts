import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AccessGrant, Permission } from "@opengeni/contracts";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import { createDb, createSocialConnection, type DbClient } from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import { registerSocialRoutes } from "../src/routes/social";

// Recording a social post (real PostgreSQL): a member records posts on their
// own account; a workspace-owned account stays a workspace setting.

const DELEGATION_SECRET = "social-posts-member-test-secret-at-least-32-bytes";

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let app: Hono;

type Workspace = { accountId: string; workspaceId: string };

async function freshWorkspace(name: string): Promise<Workspace> {
  const admin = shared!.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${name}) returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, ${name}) returning id`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

async function bearer(
  workspace: Workspace,
  subjectId: string,
  permissions: Permission[],
): Promise<string> {
  const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
    ...workspace,
    subjectId,
    subjectLabel: subjectId,
    permissions,
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3_600,
  });
  return `Bearer ${token}`;
}

async function post(
  auth: string,
  workspace: Workspace,
  connectionId: string,
  publishedAt = new Date().toISOString(),
) {
  const response = await app.request(
    `http://x/v1/workspaces/${workspace.workspaceId}/social/posts`,
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: auth },
      body: JSON.stringify({
        connectionId,
        text: "Shipped today",
        publishedAt,
      }),
    },
  );
  return { status: response.status, text: await response.text() };
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-social-posts-member");
  if (!shared) return;
  client = createDb(shared.appUrl);
  app = new Hono();
  registerSocialRoutes(app, {
    db: client.db,
    settings: testSettings({
      databaseUrl: shared.appUrl,
      productAccessMode: "managed",
      delegationSecret: DELEGATION_SECRET,
    }),
  } as unknown as ApiRouteDeps);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

describe("recording social posts", () => {
  test("members record posts on their own account, not on the workspace's", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("social posts member");
    const member = [
      "workspace:read",
      "sessions:create",
      "connections:read",
      "connections:write",
    ] as Permission[];
    const alice = await bearer(workspace, "user:alice", member);
    const bob = await bearer(workspace, "user:bob", member);
    const reader = await bearer(workspace, "user:reader", ["workspace:read"]);
    const admin = await bearer(workspace, "user:admin", ["workspace:admin"]);

    const own = await createSocialConnection(client.db, {
      ...workspace,
      subjectId: "user:alice",
      provider: "x",
      accountHandle: `alice-${crypto.randomUUID()}`,
      status: "active",
    });
    const team = await createSocialConnection(client.db, {
      ...workspace,
      subjectId: null,
      provider: "x",
      accountHandle: `team-${crypto.randomUUID()}`,
      status: "active",
    });
    expect(own.ownership).toBe("personal");
    expect(team.ownership).toBe("workspace");

    // Alice records a post on her own account.
    expect((await post(alice, workspace, own.id)).status).toBe(201);
    // Bob can't see Alice's account, let alone post on it.
    expect((await post(bob, workspace, own.id)).status).toBe(404);
    // Without connections:write nothing is recorded.
    expect((await post(reader, workspace, own.id)).status).toBe(403);
    // The workspace's own account is a workspace setting.
    const refused = await post(alice, workspace, team.id);
    expect(refused.status).toBe(403);
    expect(refused.text).toContain("Only a workspace admin");
    expect((await post(admin, workspace, team.id)).status).toBe(201);
  }, 120_000);

  test("a date outside the years PostgreSQL reads is refused, not a server error", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("social posts dates");
    const alice = await bearer(workspace, "user:alice", [
      "workspace:read",
      "sessions:create",
      "connections:read",
      "connections:write",
    ] as Permission[]);
    const own = await createSocialConnection(client.db, {
      ...workspace,
      subjectId: "user:alice",
      provider: "x",
      accountHandle: `alice-${crypto.randomUUID()}`,
      status: "active",
    });
    expect((await post(alice, workspace, own.id)).status).toBe(201);

    const list = async (since: string) => {
      const response = await app.request(
        `http://x/v1/workspaces/${workspace.workspaceId}/social/posts?since=${encodeURIComponent(since)}`,
        { headers: { authorization: alice } },
      );
      return { status: response.status, text: await response.text() };
    };
    // The first and last instants PostgreSQL reads keep working.
    const first = await list("0001-01-01T00:00:00.000Z");
    expect(first.status, first.text).toBe(200);
    expect(JSON.parse(first.text)).toHaveLength(1);
    const last = await list("9999-12-31T23:59:59.999Z");
    expect(last.status, last.text).toBe(200);
    expect(JSON.parse(last.text)).toHaveLength(0);
    for (const since of [
      "0000-12-31T23:59:59.999Z",
      "-000001-01-01T00:00:00.000Z",
      "+010000-01-01T00:00:00.000Z",
    ]) {
      const refused = await list(since);
      expect(refused.status, `${since}: ${refused.text}`).toBe(422);
      expect(refused.text).toContain("since must be");
    }

    // Recording a post with such a date.
    const recorded = await post(alice, workspace, own.id, "0000-06-01T00:00:00.000Z");
    expect(recorded.status, recorded.text).toBe(422);
    expect(recorded.text).toContain("publishedAt must be");
  }, 120_000);

  test("the daily analysis tool refuses such a date only when it reads posts", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("social analysis dates");
    const analysis = async (since: string) => {
      const server = buildOpenGeniMcpServer(
        {
          db: client.db,
          settings: testSettings({ databaseUrl: shared!.appUrl, sandboxBackend: "none" }),
          objectStorage: null,
        } as unknown as ApiRouteDeps,
        {
          ...workspace,
          subjectId: "user:alice",
          permissions: ["workspace:read", "connections:read"],
          metadata: { firstPartyMcpTools: ["social_daily_analysis_context"] },
        } as AccessGrant,
      );
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      const mcp = new Client({ name: "social-dates-test", version: "1" });
      await server.connect(serverTransport);
      await mcp.connect(clientTransport);
      try {
        const result = await mcp.callTool({
          name: "social_daily_analysis_context",
          arguments: { since },
        });
        return { failed: result.isError === true, text: JSON.stringify(result.content) };
      } finally {
        await Promise.all([mcp.close(), server.close()]);
      }
    };
    const yearZero = "0000-06-01T00:00:00.000Z";
    // No account is connected, so no posts are read.
    const empty = await analysis(yearZero);
    expect(empty.failed, empty.text).toBe(false);
    expect((await analysis("not a date")).text).toContain("since must be an ISO date-time");

    await createSocialConnection(client.db, {
      ...workspace,
      subjectId: "user:alice",
      provider: "x",
      accountHandle: `alice-${crypto.randomUUID()}`,
      status: "connected",
    });
    const refused = await analysis(yearZero);
    expect(refused.failed, refused.text).toBe(true);
    expect(refused.text).toContain("in the years 0001 to 9999");
    const read = await analysis("2020-01-01T00:00:00.000Z");
    expect(read.failed, read.text).toBe(false);
  }, 120_000);

  test("connecting the same account twice is a conflict, not a server error", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("social duplicate");
    const authorization = await bearer(workspace, "user:admin", ["workspace:admin"]);
    const connect = async () =>
      (
        await app.request(`http://x/v1/workspaces/${workspace.workspaceId}/social/connections`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization },
          body: JSON.stringify({ provider: "x", accountHandle: "acme" }),
        })
      ).status;
    expect(await connect()).toBe(201);
    expect(await connect()).toBe(409);
  }, 60_000);
});
