import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Permission, Workspace } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  createApiKey,
  createDb,
  createWorkspace,
  listWorkspacePage,
  pageWorkspaceList,
  withRlsContext,
  type DbClient,
  type WorkspacePageSource,
} from "@opengeni/db";
import { sql } from "drizzle-orm";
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

const PAGE_ROUTINE =
  "opengeni_private.list_organization_workspace_page_v1(uuid, timestamptz, uuid, uuid[], integer)";

async function runtimeMayRunPage() {
  const [row] = await shared!.admin<{ granted: boolean }[]>`
    select has_function_privilege('opengeni_app', to_regprocedure(${PAGE_ROUTINE}), 'EXECUTE')
      as granted`;
  return row!.granted;
}

/** Runs `body` as a later release will, with the page capability granted to the runtime. */
async function withPageGranted<T>(body: () => Promise<T>): Promise<T> {
  await shared!.admin.unsafe(`grant execute on function ${PAGE_ROUTINE} to opengeni_app`);
  try {
    return await body();
  } finally {
    await shared!.admin.unsafe(`revoke execute on function ${PAGE_ROUTINE} from opengeni_app`);
  }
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
    // The same pages once a later release grants the page capability.
    const granted = await withPageGranted(() => followRoute(headers, 3));
    expect(granted).toEqual(paged);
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
    // 1917 creates the page capability withheld; organization pages read the
    // inventory until a later migration grants it.
    expect(await runtimeMayRunPage()).toBe(false);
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
    await withPageGranted(async () => {
      expect(await runtimeMayRunPage()).toBe(true);
      expect(await followDb({ kind: "organization", accountId: org.accountId }, 2)).toEqual(
        org.newestFirst,
      );
      expect(
        await followDb({ kind: "organization", accountId: org.accountId, workspaceIds: scoped }, 1),
      ).toEqual(scoped);
    });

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

  test("the organization page capability returns only its page, under its own account only", async () => {
    if (!client) return;
    const org = await organization(5);
    const page = (after: [string, string] | null, limit: number, accountId = org.accountId) =>
      withRlsContext(
        client!.db,
        { accountId: org.accountId, workspaceId: null },
        async (tx) =>
          (await tx.execute(
            sql`select workspace_id from opengeni_private.list_organization_workspace_page_v1(
              ${accountId}::uuid, ${after?.[0] ?? null}::timestamptz, ${after?.[1] ?? null}::uuid,
              null::uuid[], ${limit}::integer)`,
          )) as unknown as { workspace_id: string }[],
      );
    const refusal = async (attempt: Promise<unknown>) =>
      await attempt.then(
        () => "",
        (error: { cause?: { message?: string } }) => String(error.cause?.message ?? error),
      );
    // Withheld from the runtime until a later migration grants it.
    expect(await refusal(page(null, 2))).toContain("permission denied");
    await withPageGranted(async () => {
      const first = await page(null, 2);
      expect(first.map((row) => row.workspace_id)).toEqual(org.newestFirst.slice(0, 2));
      const [{ created_at: lastCreated } = { created_at: "" }] = await shared!.admin<
        { created_at: string }[]
      >`select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at
        from workspaces where id = ${org.newestFirst[1]!}`;
      const second = await page([lastCreated, org.newestFirst[1]!], 10);
      // The rest, without the members' personal workspace.
      expect(second.map((row) => row.workspace_id)).toEqual(org.newestFirst.slice(2));
      expect(await refusal(page(null, 2, crypto.randomUUID()))).toBe(
        "organization workspace inventory authority required",
      );
      expect(await refusal(page(null, 1001))).toBe(
        "organization workspace page limit must be from 1 to 1000",
      );
    });
  }, 180_000);

  test("a malformed limit or cursor is refused", async () => {
    if (!app) return;
    const org = await organization(1);
    const headers = await apiKey(org.accountId, organizationReadApiKeyPermissions);
    // Shape-valid cursors with impossible times are malformed too, not server errors.
    const cursorAt = (time: string) =>
      Buffer.from(JSON.stringify([time, crypto.randomUUID()]), "utf8").toString("base64url");
    for (const query of [
      "limit=0",
      "limit=x",
      "limit=1.5",
      "cursor=nope",
      `cursor=${cursorAt("2026-99-99T99:99:99.000000Z")}`,
      `cursor=${cursorAt("2026-02-30T00:00:00.000000Z")}`,
      `cursor=${cursorAt("2026-01-01T24:00:00.000000Z")}`,
      `cursor=${cursorAt("0000-01-01T00:00:00.000000Z")}`,
    ]) {
      expect((await get(`/v1/workspaces?view=page&${query}`, headers)).status).toBe(400);
    }
    // A real time and id that match no workspace simply end the list.
    const past = await get(
      `/v1/workspaces?view=page&cursor=${cursorAt("2001-02-03T04:05:06.123456Z")}`,
      headers,
    );
    expect(past.status).toBe(200);
    expect(past.body).toEqual({ workspaces: [], nextCursor: null });
  }, 180_000);

  test("a limit or cursor alone selects the page view, and a large limit gets the largest page", async () => {
    if (!app) return;
    const org = await organization(3);
    const headers = await apiKey(org.accountId, organizationReadApiKeyPermissions);
    const first = await get("/v1/workspaces?limit=2", headers);
    expect(first.status).toBe(200);
    const firstPage = first.body as { workspaces: Workspace[]; nextCursor: string | null };
    expect(firstPage.workspaces.map((w) => w.id)).toEqual(org.newestFirst.slice(0, 2));
    expect(firstPage.nextCursor).toBeTruthy();
    const rest = await get(`/v1/workspaces?cursor=${firstPage.nextCursor}`, headers);
    expect(rest.body).toMatchObject({ nextCursor: null });
    expect((rest.body as { workspaces: Workspace[] }).workspaces.map((w) => w.id)).toEqual(
      org.newestFirst.slice(2),
    );
    const large = await get("/v1/workspaces?limit=5000", headers);
    expect(large.status).toBe(200);
    expect(large.body).toMatchObject({ nextCursor: null });
    expect((large.body as { workspaces: Workspace[] }).workspaces).toHaveLength(3);
    // Without them the route keeps its historical complete array.
    expect(Array.isArray((await get("/v1/workspaces", headers)).body)).toBe(true);
  }, 180_000);
});
