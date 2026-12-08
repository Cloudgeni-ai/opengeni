import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Permission, Workspace } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  createApiKey,
  createDb,
  createWorkspace,
  listWorkspacePage,
  pageWorkspaceList,
  type DbClient,
  type WorkspacePageSource,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { sha256Hex } from "@opengeni/contracts/values";
import { Hono } from "hono";
import { organizationReadApiKeyPermissions } from "../src/routes/api-keys";
import { registerWorkspaceRoutes } from "../src/routes/workspaces";

/**
 * `GET /v1/workspaces?view=page` returns bounded pages, newest first, with a
 * cursor; following the cursors yields exactly the historical complete list.
 */

let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;
let app: Hono | null = null;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-workspace-list-page");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("workspace list page tests require PostgreSQL");
    }
    return;
  }
  client = createDb(shared.appUrl);
  const deps = {
    db: client.db,
    bus: new MemoryEventBus(),
    settings: testSettings({ productAccessMode: "managed", sandboxBackend: "none" }),
    githubStateSecret: "test",
    objectStorage: null,
    managedAuth: {
      api: { getSession: async () => ({ headers: new Headers(), response: null }) },
    } as never,
  } as unknown as ApiRouteDeps;
  app = new Hono();
  registerWorkspaceRoutes(app, deps);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

async function apiKey(accountId: string, permissions: Permission[], workspaceId?: string) {
  const token = `ogk_${crypto.randomUUID().replaceAll("-", "")}`;
  await createApiKey(client!.db, {
    accountId,
    workspaceId: workspaceId ?? null,
    name: "List pages",
    prefix: token.slice(0, 14),
    keyHash: await sha256Hex(token),
    permissions,
    ...(workspaceId ? {} : { credentialKind: "organization" as const }),
  });
  return { authorization: `Bearer ${token}` };
}

/** An organization with a personal workspace and `count` shared ones, some created at the same instant. */
async function organization(count: number) {
  const [account] = await shared!.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('list pages') returning id`;
  const accountId = account!.id;
  const personal = await createWorkspace(client!.db, { accountId, name: "Personal" });
  const subjectId = `user:owner-${crypto.randomUUID()}`;
  await shared!.admin`insert into organization_memberships
    (account_id, subject_id, status, personal_workspace_id)
    values (${accountId}, ${subjectId}, 'active', ${personal.id})`;
  const sharedIds: string[] = [];
  for (let index = 0; index < count; index += 1) {
    sharedIds.push((await createWorkspace(client!.db, { accountId, name: `Team ${index}` })).id);
  }
  // Ties in creation time are ordered by id, across page boundaries too.
  await shared!.admin`update workspaces set created_at = '2026-01-01T00:00:00.123456Z'
    where id in ${shared!.admin(sharedIds.slice(0, Math.ceil(count / 2)))}`;
  await shared!.admin`insert into workspace_memberships (account_id, workspace_id, subject_id)
    select ${accountId}::uuid, id, ${subjectId} from workspaces where id in ${shared!.admin(sharedIds)}`;
  const [{ ids } = { ids: [] }] = await shared!.admin<{ ids: string[] }[]>`
    select array_agg(id::text order by created_at desc, id desc) as ids
    from workspaces where id in ${shared!.admin(sharedIds)}`;
  return { accountId, personal, subjectId, newestFirst: ids };
}

async function get(path: string, headers: Record<string, string>) {
  const response = await app!.request(`http://x${path}`, { headers });
  const text = await response.text();
  return { status: response.status, body: response.ok ? (JSON.parse(text) as unknown) : text };
}

async function followRoute(headers: Record<string, string>, limit: number) {
  const ids: string[] = [];
  const sizes: number[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 50; guard += 1) {
    const query = new URLSearchParams({ view: "page", limit: String(limit) });
    if (cursor) query.set("cursor", cursor);
    const { status, body } = await get(`/v1/workspaces?${query}`, headers);
    expect(status).toBe(200);
    const page = body as { workspaces: Workspace[]; nextCursor: string | null };
    sizes.push(page.workspaces.length);
    ids.push(...page.workspaces.map((workspace) => workspace.id));
    if (!page.nextCursor) return { ids, sizes };
    cursor = page.nextCursor;
  }
  throw new Error("the cursor never ended");
}

async function followDb(source: WorkspacePageSource, limit: number) {
  const ids: string[] = [];
  let cursor: string | null = null;
  for (let guard = 0; guard < 50; guard += 1) {
    const page = await listWorkspacePage(client!.db, { source, limit, cursor });
    expect(page.workspaces.length).toBeLessThanOrEqual(limit);
    ids.push(...page.workspaces.map((workspace) => workspace.id));
    if (!page.nextCursor) return ids;
    cursor = page.nextCursor;
  }
  throw new Error("the cursor never ended");
}

describe("workspace list pages", () => {
  test("an organization key pages through exactly the complete list", async () => {
    if (!app) return;
    const org = await organization(7);
    const headers = await apiKey(org.accountId, organizationReadApiKeyPermissions);
    const legacy = await get("/v1/workspaces", headers);
    expect(legacy.status).toBe(200);
    const legacyIds = (legacy.body as Workspace[]).map((workspace) => workspace.id);
    expect(legacyIds.toSorted()).toEqual(org.newestFirst.toSorted());
    const paged = await followRoute(headers, 3);
    expect(paged.ids).toEqual(org.newestFirst);
    expect(paged.sizes).toEqual([3, 3, 1]);
    // The default page holds them all.
    const whole = await get("/v1/workspaces?view=page", headers);
    expect(whole.body).toMatchObject({ nextCursor: null });
    expect((whole.body as { workspaces: Workspace[] }).workspaces.map((w) => w.id)).toEqual(
      org.newestFirst,
    );
  }, 180_000);

  test("a workspace key's page holds its one workspace", async () => {
    if (!app) return;
    const org = await organization(2);
    const headers = await apiKey(org.accountId, ["workspace:read"], org.newestFirst[1]);
    const { status, body } = await get("/v1/workspaces?view=page&limit=1", headers);
    expect(status).toBe(200);
    expect(body).toMatchObject({ nextCursor: null });
    expect((body as { workspaces: Workspace[] }).workspaces.map((w) => w.id)).toEqual([
      org.newestFirst[1]!,
    ]);
  }, 180_000);

  test("every page source and the in-memory pager agree on order and cursors", async () => {
    if (!client) return;
    const org = await organization(5);
    expect(await followDb({ kind: "subject", subjectId: org.subjectId }, 2)).toEqual(
      org.newestFirst,
    );
    expect(
      await followDb({ kind: "ids", workspaceIds: [...org.newestFirst].reverse() }, 2),
    ).toEqual(org.newestFirst);
    expect(await followDb({ kind: "organization", accountId: org.accountId }, 2)).toEqual(
      org.newestFirst,
    );
    const scoped = [org.newestFirst[0]!, org.newestFirst[3]!];
    expect(
      await followDb({ kind: "organization", accountId: org.accountId, workspaceIds: scoped }, 1),
    ).toEqual(scoped);

    const all = (
      await listWorkspacePage(client!.db, {
        source: { kind: "ids", workspaceIds: org.newestFirst },
        limit: 200,
      })
    ).workspaces;
    const inMemory: string[] = [];
    let cursor: string | null = null;
    do {
      const page = pageWorkspaceList([...all].reverse(), { limit: 2, cursor });
      inMemory.push(...page.workspaces.map((workspace) => workspace.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(inMemory).toEqual(org.newestFirst);
  }, 180_000);

  test("a malformed limit or cursor is refused", async () => {
    if (!app) return;
    const org = await organization(1);
    const headers = await apiKey(org.accountId, organizationReadApiKeyPermissions);
    for (const query of ["limit=0", "limit=201", "limit=x", "limit=1.5", "cursor=nope"]) {
      expect((await get(`/v1/workspaces?view=page&${query}`, headers)).status).toBe(400);
    }
    // Without the page view the historical array ignores them.
    expect((await get("/v1/workspaces?limit=0&cursor=nope", headers)).status).toBe(200);
  }, 180_000);
});
