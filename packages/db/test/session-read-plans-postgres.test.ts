import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type postgres from "postgres";

import {
  bootstrapWorkspace,
  createDb,
  createSession,
  getSession,
  getSessionAuthorizationFacts,
  getSessionForSubject,
  hasPendingSteerForTurn,
  hasPendingTurnAdditionForTurn,
  installApiIntegration,
  listInstalledApiIntegrations,
  readActiveSandbox,
  withRlsContext,
} from "../src";
import { evaluateSessionControls } from "../src/session-control";

// Reads of one chat run many times a second on every running agent. Planning
// them costs several times their execution, because the row security of every
// table is planned with them, so a connection must keep their plans.

/** Chats in the tested workspace, next to small workspaces: a kept plan expects
 * an average workspace and must still take its rows by id in the large one. */
const LARGE_WORKSPACE = 4000;
const SMALL_WORKSPACE = 50;
const RUNS = 12;

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let driver: postgres.Sql;
let grant: Grant;
let root: string;
let child: string;
let grandchild: string;

type Grant = { accountId: string; workspaceId: string; subjectId: string };

async function newWorkspace(): Promise<Grant> {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Session read plans",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Session read plans",
    subjectId: id,
  });
  return access.workspaceGrants[0]!;
}

async function newSession(parentSessionId?: string): Promise<string> {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "hello",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    ...(parentSessionId ? { parentSessionId } : {}),
  });
  return session.id;
}

/** Copies of the root chat, below it in its own workspace, written without triggers. */
async function fillWorkspace(target: Grant, count: number) {
  const columns = await shared.admin<{ name: string }[]>`
    select column_name as name from information_schema.columns
    where table_schema = 'public' and table_name = 'sessions'
      and generation_expression is null and is_identity = 'NO'
    order by ordinal_position`;
  const own = target.workspaceId === grant.workspaceId;
  const value: Record<string, string> = {
    id: "copy.id",
    root_session_id: own ? "session.id" : "copy.id",
    parent_session_id: own ? "session.id" : "null",
    account_id: `'${target.accountId}'::uuid`,
    workspace_id: `'${target.workspaceId}'::uuid`,
  };
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx.unsafe(
      `insert into sessions (${columns.map(({ name }) => `"${name}"`).join(", ")})
       select ${columns.map(({ name }) => value[name] ?? `session."${name}"`).join(", ")}
       from sessions session, (select gen_random_uuid() as id from generate_series(1, $2::int)) copy
       where session.id = $1::uuid`,
      [root, count],
    );
  });
}

/** Without one, the list ends before its large statement. */
async function installIntegration() {
  const url = "https://inventory.example.com/v1/";
  await installApiIntegration(client.db, {
    ...grant,
    capabilityId: "api:inventory",
    pluginKey: "integration/inventory",
    serverId: "inventory_api",
    name: "Inventory API",
    description: "Read inventory.",
    category: "operations",
    tags: [],
    definitionId: "inventory",
    definitionProvenance: "workspace",
    providerDomain: "inventory.example.com",
    protocol: "openapi",
    baseUrl: url,
    sourceUrl: `${url}openapi.json`,
    authScheme: { kind: "none" },
    requiredScopes: [],
    ownership: "workspace",
    revision: {
      id: `openapi:${"1".repeat(24)}`,
      protocol: "openapi",
      definitionId: "inventory",
      contentSha256: "1".repeat(64),
      source: { url: `${url}openapi.json` },
      title: "Inventory API",
      tools: [
        {
          id: "list_items",
          operationKey: "listItems",
          name: "List items",
          description: "List inventory items.",
          inputSchema: { type: "object", properties: {} },
          safety: "read",
          approvalMode: "never",
          deprecated: false,
        },
      ],
      bindings: {
        list_items: { method: "get", pathTemplate: "/items", serverUrl: url, parameters: [] },
      },
    },
  });
}

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-read-plans");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  // Setup has its own pool: PostgreSQL weighs a kept plan against the cost of a
  // connection's earlier runs, and here those saw nearly empty tables.
  client = createDb(shared.appUrl, { max: 1 });
  grant = await newWorkspace();
  root = await newSession();
  child = await newSession(root);
  grandchild = await newSession(child);
  await fillWorkspace(grant, LARGE_WORKSPACE);
  for (let index = 0; index < 8; index += 1) {
    await fillWorkspace(await newWorkspace(), SMALL_WORKSPACE);
  }
  await installIntegration();
  await shared.admin`analyze`;
  await client.close();
  // One connection, so that its plans are the whole pool's plans.
  client = createDb(shared.appUrl, { max: 1 });
  driver = (client.db as unknown as { $client: postgres.Sql }).$client;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** Statements this connection planned for their values, by how often. */
async function customPlans(): Promise<Map<string, number>> {
  const rows = await driver.unsafe<{ statement: string; plans: number }[]>(
    `select statement, custom_plans::int as plans from pg_prepared_statements`,
  );
  return new Map(rows.map((row) => [row.statement, row.plans]));
}

/** Runs a read often and returns how many times each statement was planned anew. */
async function replanned(read: () => Promise<unknown>): Promise<Record<string, number>> {
  // Statements first seen here are parsed now; only their planning is counted.
  const before = await customPlans();
  for (let run = 0; run < RUNS; run += 1) await read();
  const counts: Record<string, number> = {};
  for (const [statement, plans] of await customPlans()) {
    // The transaction's own settings statement has no table and plans in microseconds.
    if (statement.includes("set_config(")) continue;
    const added = plans - (before.get(statement) ?? 0);
    if (added > 0) counts[statement.replace(/\s+/g, " ").trim().slice(0, 120)] = added;
  }
  return counts;
}

test("the integration read by the plan test is the installed one", async () => {
  const installed = await listInstalledApiIntegrations(
    client.db,
    grant.workspaceId,
    grant.subjectId,
  );
  expect(installed.map((integration) => integration.capabilityId)).toEqual(["api:inventory"]);
}, 60_000);

const scope = () => ({ accountId: grant.accountId, workspaceId: grant.workspaceId });

describe("reads of one chat keep their plans", () => {
  const reads: Record<string, () => Promise<unknown>> = {
    "who may open the chat": () =>
      getSessionAuthorizationFacts(client.db, { ...scope(), sessionId: child }),
    "who may open the chat, for an agent": () =>
      getSessionAuthorizationFacts(client.db, {
        ...scope(),
        sessionId: child,
        caller: { sessionId: root, attemptId: crypto.randomUUID() },
      }),
    "the chat": () => getSession(client.db, grant.workspaceId, grandchild),
    "the chat for its reader": () =>
      getSessionForSubject(client.db, grant.workspaceId, grandchild, grant.subjectId),
    "a waiting Steer": () =>
      hasPendingSteerForTurn(client.db, {
        ...scope(),
        sessionId: child,
        turnId: crypto.randomUUID(),
      }),
    "a waiting addition": () =>
      hasPendingTurnAdditionForTurn(client.db, {
        ...scope(),
        sessionId: child,
        turnId: crypto.randomUUID(),
      }),
    "the active machine": () => readActiveSandbox(client.db, grant.workspaceId, child),
    "the installed integrations": () =>
      listInstalledApiIntegrations(client.db, grant.workspaceId, grant.subjectId),
  };
  for (const [name, read] of Object.entries(reads)) {
    test(
      name,
      async () => {
        expect(await replanned(read)).toEqual({});
      },
      60_000,
    );
  }
});

test("the walk up a chat's parents keeps its plan in any transaction", async () => {
  const pauses = (sessionIds: string[]) =>
    withRlsContext(client.db, scope(), (tx) =>
      evaluateSessionControls(tx, grant.workspaceId, sessionIds),
    );
  // PostgreSQL plans a statement for its values five times before it may keep a plan.
  for (let run = 0; run < 6; run += 1) await pauses([grandchild]);
  const counts = await replanned(() => pauses([grandchild]));
  expect(Object.keys(counts).filter((statement) => statement.includes("ancestry as"))).toEqual([]);
}, 60_000);

test("a kept plan reads a chat's own rows in a workspace much larger than the average", async () => {
  // A warm plan, then the blocks one more read touches: a plan that reads the
  // workspace would touch hundreds.
  await getSession(client.db, grant.workspaceId, grandchild);
  const rowsRead = async () => {
    // The connection reports its counters when idle, at most once a second.
    await driver.unsafe("select pg_stat_force_next_flush()");
    await driver.unsafe("select 1");
    const [row] = await shared.admin<{ rows: number }[]>`
      select (seq_tup_read + idx_tup_fetch)::int as rows
      from pg_stat_user_tables where relname = 'sessions'`;
    return row!.rows;
  };
  const before = await rowsRead();
  const detail = await getSession(client.db, grant.workspaceId, grandchild);
  expect(detail).toMatchObject({ id: grandchild, parentSessionId: child });
  expect(detail!.effectiveControl.state).toBe("active");
  const read = (await rowsRead()) - before;
  expect(read).toBeGreaterThan(0);
  expect(read).toBeLessThan(100);
}, 60_000);
