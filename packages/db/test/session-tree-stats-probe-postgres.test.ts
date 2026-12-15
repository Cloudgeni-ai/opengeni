import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type postgres from "postgres";
import {
  createDb,
  createSession,
  sessionTreeStatsForSessions,
  withWorkspaceRls,
  type DbClient,
} from "../src/index";

// Tree stats cost a long planning pass per call (the plan cache keeps
// re-planning it for one root), so roots without children must not reach it.
const STATS_STATEMENT = 'as "rootId"';
let shared: SharedTestDatabase;
let client: DbClient;
const statements: string[] = [];

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-tree-stats-probe");
  if (!acquired) throw new Error("Session tree stats tests require real PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl);
  const driver = (client.db as unknown as { $client: postgres.Sql }).$client;
  driver.options.debug = (_connection, query) => statements.push(query);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function workspace() {
  const [account] = await shared.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('tree-stats-probe') returning id`;
  const [created] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'tree-stats-probe') returning id`;
  await shared.admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${created!.id}, ${account!.id})`;
  return { accountId: account!.id, workspaceId: created!.id };
}

async function session(
  scope: { accountId: string; workspaceId: string },
  parentSessionId?: string,
) {
  return await createSession(client.db, {
    ...scope,
    initialMessage: "tree stats probe",
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    ...(parentSessionId ? { parentSessionId } : {}),
  });
}

async function stats(workspaceId: string, rootIds: string[]) {
  statements.length = 0;
  const result = await withWorkspaceRls(client.db, workspaceId, (scoped) =>
    sessionTreeStatsForSessions(scoped, workspaceId, rootIds),
  );
  return { result, statsStatements: statements.filter((q) => q.includes(STATS_STATEMENT)) };
}

test("roots without children answer empty without the tree stats statement", async () => {
  const scope = await workspace();
  const lone = await session(scope);
  const other = await session(scope);
  const { result, statsStatements } = await stats(scope.workspaceId, [lone.id, other.id]);
  expect(statsStatements).toHaveLength(0);
  expect(result.size).toBe(0);
});

test("only roots with children reach the tree stats statement, with unchanged stats", async () => {
  const scope = await workspace();
  const parent = await session(scope);
  const child = await session(scope, parent.id);
  await session(scope, child.id);
  const lone = await session(scope);
  const { result, statsStatements } = await stats(scope.workspaceId, [lone.id, parent.id]);
  expect(statsStatements).toHaveLength(1);
  expect(result.has(lone.id)).toBe(false);
  expect(result.get(parent.id)).toMatchObject({
    directChildren: 1,
    totalDescendants: 2,
    truncated: false,
  });
  // A child is itself a root with a child.
  expect((await stats(scope.workspaceId, [child.id])).result.get(child.id)).toMatchObject({
    directChildren: 1,
    totalDescendants: 1,
  });
});

test("a root on a legacy parent cycle still reads as truncated", async () => {
  const scope = await workspace();
  const looped = await session(scope);
  const child = await session(scope, looped.id);
  // Lineage is immutable today; recreate the legacy row behind its guard.
  await shared.admin.begin(async (tx) => {
    await tx`alter table sessions disable trigger session_depth_snapshot_immutable`;
    await tx`update sessions set parent_session_id = ${child.id} where id = ${looped.id}`;
    await tx`alter table sessions enable trigger session_depth_snapshot_immutable`;
  });
  const { result, statsStatements } = await stats(scope.workspaceId, [looped.id]);
  expect(statsStatements).toHaveLength(1);
  expect(result.get(looped.id)).toMatchObject({ totalDescendants: 1, truncated: true });
});
