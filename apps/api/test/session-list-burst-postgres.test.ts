import { afterAll, beforeAll, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createDb,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectRls,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import type postgres from "postgres";
import { createApp } from "../src/app";

const concurrentLists = 16;
const pageSize = 40;
const subjectId = `user:session-list-burst-${crypto.randomUUID()}`;
const delegationSecret = "session-list-burst-fixture-only";
const benchmark = process.env.OPENGENI_BENCH_SESSION_LIST === "1";
type Statement = { query: string; parameters: unknown[] };
const statements = new AsyncLocalStorage<Statement[]>();
let shared: RestrictedRuntimeTestDatabase;
let client: DbClient;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  const fixture = await acquireRestrictedRuntimeTestDatabase("session-list-burst");
  if (!fixture) throw new Error("Session list burst tests require real PostgreSQL");
  shared = fixture;
  client = createDb(shared.appUrl, {
    searchPath: shared.schema,
    max: 32,
    preparedStatements: false,
  });
  const driver = (client.db as unknown as { $client: postgres.Sql }).$client;
  driver.options.debug = (_connection, query, parameters) => {
    if (
      query.includes('"session_event_cursors"') &&
      query.includes('order by "session_event_cursors"')
    )
      statements.getStore()?.push({ query, parameters });
  };
  app = createApp({
    db: client.db,
    settings: testSettings({ productAccessMode: "managed", delegationSecret }),
    bus: new MemoryEventBus(),
    managedAuth: null,
    objectStorage: null,
    githubStateSecret: delegationSecret,
  } as Parameters<typeof createApp>[0]);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** Chats a workspace gets from the ordinary insert; larger ones copy these. */
const ordinaryChats = 10;

async function seedWorkspace(ordinal: number, count: number) {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: subjectId,
    accountName: "Session list burst",
    workspaceExternalSource: "test",
    workspaceExternalId: `${subjectId}-${ordinal}`,
    workspaceName: `List test workspace ${ordinal}`,
    subjectId,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  await withWorkspaceSessionActivityRls(client.db, workspaceId, (tx) =>
    tx.execute(sql`
      with generated as materialized (
        select i, gen_random_uuid() id from generate_series(1, ${Math.min(count, ordinaryChats)}) i
      )
      insert into sessions (
        id, account_id, workspace_id, status, title, initial_message, model,
        reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id,
        tool_policy, created_at, updated_at
      )
      select id, ${accountId}::uuid, ${workspaceId}::uuid, 'idle', 'Chat ' || i,
        'List fixture', 'test-model', 'medium', 'standard', 'none', id,
        '{"mode":"explicit","inheritedFromSessionId":null}'::jsonb,
        now() - i * interval '1 minute', now() - i * interval '1 minute'
      from generated
    `),
  );
  if (count > ordinaryChats) await copyChats(workspaceId, count);
  const token = await signDelegatedAccessToken(delegationSecret, {
    accountId,
    workspaceId,
    subjectId,
    principalKind: "human_session",
    permissions: ["sessions:read", "workspace:read"],
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  return { workspaceId, token };
}

/**
 * Fill a workspace up to `count` chats with copies of its first one: the rows
 * its triggers produced, with their own ids and times. Running those triggers
 * for each of 10,000 chats took a minute or two, nearly all of this test.
 */
async function copyChats(workspaceId: string, count: number) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      with first_chat as (
        select s as chat, c as cursor
        from sessions s join session_event_cursors c on c.session_id = s.id
        where s.workspace_id = ${workspaceId}
        order by s.created_at desc limit 1
      ), copies as materialized (
        select gen_random_uuid() id, 'Chat ' || i title, now() - i * interval '1 minute' as active_at
        from generate_series(${ordinaryChats + 1}::int, ${count}::int) i
      ), chats as (
        insert into sessions
        select chat.* from first_chat, copies, jsonb_populate_record(first_chat.chat,
          jsonb_build_object('id', id, 'root_session_id', id, 'sandbox_group_id', id,
            'title', title, 'created_at', active_at, 'updated_at', active_at)) chat
      )
      insert into session_event_cursors
      select cursor.* from first_chat, copies, jsonb_populate_record(first_chat.cursor,
        jsonb_build_object('session_id', id, 'activity_at', active_at)) cursor
    `;
  });
}

type PlanNode = {
  "Node Type": string;
  "Index Name"?: string;
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
};

function flatten(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(flatten)];
}

test("concurrent session-list pages read only a page of the workspace's activity index", async () => {
  const workspaces = [];
  for (let i = 0; i < (benchmark ? 24 : concurrentLists); i++) {
    workspaces.push(
      await seedWorkspace(i, i === 0 ? 10_000 : benchmark ? (i < 12 ? 1_500 : 350) : 120),
    );
  }
  await shared.admin`analyze sessions`;
  await shared.admin`analyze session_event_cursors`;
  await shared.admin`analyze session_pins`;

  async function read({ workspaceId, token }: (typeof workspaces)[number]) {
    const captured: Statement[] = [];
    const start = performance.now();
    const response = await statements.run(captured, () =>
      app.request(
        `/v1/workspaces/${workspaceId}/sessions?view=page&projection=summary&parentSessionId=null&limit=${pageSize}`,
        { headers: { authorization: `Bearer ${token}` } },
      ),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      sessions: Array<{ id: string; workspaceId: string }>;
    };
    expect(body.sessions).toHaveLength(pageSize);
    expect(new Set(body.sessions.map((session) => session.workspaceId))).toEqual(
      new Set([workspaceId]),
    );
    const [statement] = captured;
    if (!statement || captured.length !== 1)
      throw new Error("Expected one ordinary activity page query");
    return { ...statement, ms: performance.now() - start };
  }

  const largest = workspaces[0]!;
  await read(largest);
  const fanOut = await Promise.all(workspaces.slice(0, concurrentLists).map(read));
  const sameWorkspace = await Promise.all(
    Array.from({ length: concurrentLists }, () => read(largest)),
  );
  const ordinary = sameWorkspace[0]!;
  for (const mode of ["force_custom_plan", "force_generic_plan"]) {
    await withWorkspaceSubjectRls(client.db, largest.workspaceId, subjectId, async (tx) => {
      await tx.execute(sql.raw(`set local plan_cache_mode = ${mode}`));
      await tx.execute(sql.raw(`prepare burst_list as ${ordinary.query}`));
      try {
        const args = sql.join(
          ordinary.parameters.map((value) => {
            // EXECUTE expects SQL expressions, not extended-protocol bind parameters.
            if (typeof value === "string") return sql.raw(`'${value.replaceAll("'", "''")}'`);
            if (typeof value === "number" && Number.isFinite(value)) return sql.raw(String(value));
            if (typeof value === "boolean") return value ? sql`true` : sql`false`;
            if (value === null) return sql`null`;
            throw new Error("Unexpected prepared statement fixture value");
          }),
          sql`, `,
        );
        const explained = await tx.execute(
          sql`explain (analyze, format json) execute burst_list(${args})`,
        );
        const plans = explained[0]?.["QUERY PLAN"] as
          | { Plan: PlanNode; "Execution Time": number }[]
          | undefined;
        const plan = plans?.[0];
        if (!plan) throw new Error("Expected a PostgreSQL execution plan");
        const cursors = flatten(plan.Plan).filter(
          (node) => node["Relation Name"] === "session_event_cursors",
        );
        if (benchmark)
          console.log(
            JSON.stringify({
              mode,
              planMs: plan["Execution Time"],
              cursorIndexes: cursors.map((node) => node["Index Name"]),
              fanOutMs: fanOut.map(({ ms }) => Math.round(ms)),
              sameWorkspaceMs: sameWorkspace.map(({ ms }) => Math.round(ms)),
            }),
          );
        expect(cursors).toHaveLength(1);
        expect(cursors[0]?.["Index Name"]).toBe("session_event_cursors_workspace_activity_idx");
        expect(
          (cursors[0]!["Actual Rows"] + (cursors[0]!["Rows Removed by Filter"] ?? 0)) *
            cursors[0]!["Actual Loops"],
        ).toBe(pageSize + 1);
      } finally {
        await tx.execute(sql`deallocate burst_list`).catch(() => undefined);
      }
    });
  }
}, 120_000);
