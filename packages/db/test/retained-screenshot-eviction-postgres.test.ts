import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { bootstrapWorkspace, createDb } from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let admin: postgres.Sql;
let app: postgres.Sql;

setDefaultTimeout(60_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("retained-screenshot-eviction");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
  admin = postgres(shared.adminUrl, { max: 2, onnotice: () => {} });
  app = postgres(shared.appUrl, { max: 1, onnotice: () => {} });
}, 180_000);

afterAll(async () => {
  await app?.end();
  await admin?.end();
  await client?.close();
  await shared?.release();
}, 60_000);

/** A workspace that keeps `count` images; every fifth is kept with its chat, without an expiry. */
async function workspaceWithImages(count: number) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Kept images",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Kept images",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const ws = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  await admin.begin(async (tx) => {
    // Only the images' own rows matter here, not their files.
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into retained_screenshot_artifacts (
        artifact_id, account_id, workspace_id, settlement_key, tool_call_id, tool_output_id,
        status, quota_state, media_type, size_bytes, sha256, width, height,
        ready_at, created_at, retention_expires_at
      )
      select gen_random_uuid(), ${ws.accountId}, ${ws.workspaceId}, gen_random_uuid()::text,
        'call', 'output', 'ready', 'ready', 'image/png', 1000 + n % 7, repeat('a', 64), 10, 10,
        kept.at, kept.at, case when n % 5 = 0 then null else kept.at + interval '30 days' end
      from generate_series(1, ${count}::int) n
      cross join lateral (
        -- Coarse times, so that many images leave at the same moment.
        select date_trunc('hour', now()) - ((n * 7919) % 700) * interval '1 hour' as at
      ) kept`;
  });
  await admin`analyze retained_screenshot_artifacts`;
  return ws;
}
type Workspace = Awaited<ReturnType<typeof workspaceWithImages>>;

/** Runs `statement` as the runtime role, in the workspace's scope. */
async function asRuntime(ws: Workspace, needed: number, prefix = "") {
  return await app.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${ws.accountId}, true),
      set_config('opengeni.workspace_id', ${ws.workspaceId}, true)`;
    return await tx.unsafe(
      `${prefix} select opengeni_private.make_room_for_retained_screenshot(
        '${ws.accountId}'::uuid, '${ws.workspaceId}'::uuid, ${needed}::bigint) as leaving`,
    );
  });
}

const queued = async (ws: Workspace) =>
  new Set(
    (
      await admin<{ id: string }[]>`
        select artifact_id as id from retained_screenshot_artifacts
        where workspace_id = ${ws.workspaceId} and status = 'cleanup_queued'
          and cleanup_reason = 'evicted'`
    ).map((row) => row.id),
  );

// First in the file: images already queued are read every time, as before.
test("making room for one image does not read all the others", async () => {
  const ws = await workspaceWithImages(20_000);
  const [row] = await asRuntime(ws, 1, "explain (analyze, buffers, format json)");
  const plan = (row!["QUERY PLAN"] as { Plan: Record<string, number> }[])[0]!.Plan;
  // The table alone is several hundred pages; the first call also reads the catalog.
  const pages = plan["Shared Hit Blocks"]! + plan["Shared Read Blocks"]!;
  const [table] = await admin<{ pages: number }[]>`
    select (pg_relation_size('retained_screenshot_artifacts') / 8192)::int as pages`;
  expect(table!.pages).toBeGreaterThan(400);
  const [again] = await asRuntime(ws, 2_000, "explain (analyze, buffers, format json)");
  const next = (again!["QUERY PLAN"] as { Plan: Record<string, number> }[])[0]!.Plan;
  expect(next["Shared Hit Blocks"]! + next["Shared Read Blocks"]!).toBeLessThan(100);
  expect(pages).toBeLessThan(table!.pages);
});

test("a full quota frees what leaves first, passes over locked images and stops at enough", async () => {
  const ws = await workspaceWithImages(2_000);
  const other = await workspaceWithImages(20);
  const leaving = await admin<{ id: string; size: number }[]>`
    select artifact_id as id, size_bytes::int as size from retained_screenshot_artifacts
    where workspace_id = ${ws.workspaceId}
    order by coalesce(retention_expires_at, coalesce(ready_at, created_at) + interval '30 days'),
      artifact_id`;
  const locked = [leaving[0]!.id, leaving[3]!.id, leaving[4]!.id];
  const expected = (from: Set<string>, needed: number) => {
    const ids = new Set(from);
    let bytes = leaving.filter((row) => from.has(row.id)).reduce((sum, row) => sum + row.size, 0);
    for (const row of leaving) {
      if (bytes >= needed) break;
      if (ids.has(row.id) || locked.includes(row.id)) continue;
      ids.add(row.id);
      bytes += row.size;
    }
    return { ids, bytes };
  };

  let now = new Set<string>();
  await admin.begin(async (tx) => {
    await tx`select 1 from retained_screenshot_artifacts
      where artifact_id = any(${locked}::uuid[]) for update`;
    for (const needed of [1, 1_000, 2_500, 80_000, 400_000]) {
      const want = expected(now, needed);
      const [row] = await asRuntime(ws, needed);
      expect(Number(row!.leaving)).toBe(want.bytes);
      now = await queued(ws);
      expect(now).toEqual(want.ids);
    }
  });

  // What is on its way out already counts; nothing more leaves for it.
  await asRuntime(ws, 400_000);
  expect(await queued(ws)).toEqual(now);
  // More than there is: everything leaves, and the caller learns how much that was.
  const total = leaving.reduce((sum, row) => sum + row.size, 0);
  const [all] = await asRuntime(ws, total + 1);
  expect(Number(all!.leaving)).toBe(total);
  expect((await queued(ws)).size).toBe(leaving.length);
  expect((await queued(other)).size).toBe(0);
});
