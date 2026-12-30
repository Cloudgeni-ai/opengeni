// opengeni:test-bounds-tolerate-load: the bounds are rows in a query plan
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

const benchmark = process.env.OPENGENI_BENCH_SESSION_OPENING_SEARCH === "1";
const secret = "session-opening-search-fixture-only";
const subject = `user:${crypto.randomUUID()}`;
const otherSubject = `user:${crypto.randomUUID()}`;
type Statement = { query: string; parameters: unknown[] };
type Node = {
  "Node Type": string;
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Index Name"?: string;
  "Rows Removed by Index Recheck"?: number;
  Plans?: Node[];
};
const capture = new AsyncLocalStorage<Statement[]>();
let fixture: RestrictedRuntimeTestDatabase;
let client: DbClient;
let app: ReturnType<typeof createApp>;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("session-opening-search");
  if (!acquired) throw new Error("Session search requires real PostgreSQL");
  fixture = acquired;
  client = createDb(fixture.appUrl, { searchPath: fixture.schema, max: 16 });
  const driver = (client.db as unknown as { $client: postgres.Sql }).$client;
  driver.options.debug = (_connection, query, parameters) => {
    if (query.includes('order by "session_event_cursors"')) {
      capture.getStore()?.push({ query, parameters });
    }
  };
  app = createApp({
    db: client.db,
    settings: testSettings({ productAccessMode: "managed", delegationSecret: secret }),
    bus: new MemoryEventBus(),
    managedAuth: null,
    objectStorage: null,
    githubStateSecret: secret,
  } as Parameters<typeof createApp>[0]);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await fixture?.release();
}, 60_000);

async function workspace(ordinal: number) {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: subject,
    accountName: "Search fixture",
    workspaceExternalSource: "test",
    workspaceExternalId: `${subject}-${ordinal}`,
    workspaceName: `Search fixture ${ordinal}`,
    subjectId: subject,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  const bearer = await signDelegatedAccessToken(secret, {
    accountId,
    workspaceId,
    subjectId: subject,
    principalKind: "human_session",
    permissions: ["sessions:read", "workspace:read"],
    exp: Math.floor(Date.now() / 1000) + 3600,
  });
  return { accountId, workspaceId, bearer };
}

async function seed(w: Awaited<ReturnType<typeof workspace>>, count: number, segments: number) {
  const write = (from: number, through: number) =>
    withWorkspaceSessionActivityRls(client.db, w.workspaceId, (tx) =>
      tx.execute(sql`
      with generated as materialized (
        select i, gen_random_uuid() id from generate_series(${from}::int, ${through}::int) i
      )
      insert into sessions (
        id, account_id, workspace_id, status, title, title_source, initial_message, model,
        reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id,
        tool_policy, created_at, updated_at
      )
      select id, ${w.accountId}::uuid, ${w.workspaceId}::uuid, 'idle',
        case when i % 310 = 0 then 'Deploy Zöl%' else 'Routine ' || i end,
        'user', payload || case when i % 310 = 0 then chr(92) || 'owner_under' else '' end,
        'test-model', 'medium', 'standard', 'none', id,
        '{"mode":"explicit","inheritedFromSessionId":null}'::jsonb,
        now() - i * interval '1 minute', now() - i * interval '1 minute'
      from generated
      cross join lateral (
        select string_agg(encode(decode(md5(i || '/' || k) || md5(i || '+' || k), 'hex'), 'base64'), '') payload
        from generate_series(1, ${segments}::int) k
      ) text_rows
    `),
    );
  for (let from = 1; from <= count; from += 500) {
    await write(from, Math.min(count, from + 499));
  }
}

async function search(
  w: Awaited<ReturnType<typeof workspace>>,
  q: string,
  cursor?: string,
  archiveStatus?: "all",
) {
  const params = new URLSearchParams({
    view: "page",
    limit: "6",
    parentSessionId: "null",
    search: q,
  });
  if (cursor) params.set("cursor", cursor);
  if (archiveStatus) params.set("archiveStatus", archiveStatus);
  const observed: Statement[] = [];
  const start = performance.now();
  const response = await capture.run(observed, () =>
    app.request(`/v1/workspaces/${w.workspaceId}/sessions?${params}`, {
      headers: { authorization: `Bearer ${w.bearer}` },
    }),
  );
  expect(response.status).toBe(200);
  const page = (await response.json()) as {
    sessions: Array<{ id: string; title: string }>;
    nextCursor: string | null;
  };
  expect(observed).toHaveLength(1);
  return { page, statement: observed[0]!, ms: performance.now() - start };
}

function nodes(root: Node): Node[] {
  return [root, ...(root.Plans ?? []).flatMap(nodes)];
}

async function explain(
  w: Awaited<ReturnType<typeof workspace>>,
  statement: Statement,
  pattern: string,
  mode: "force_custom_plan" | "force_generic_plan",
) {
  return withWorkspaceSubjectRls(client.db, w.workspaceId, subject, async (tx) => {
    await tx.execute(sql.raw(`set local plan_cache_mode = ${mode}`));
    await tx.execute(
      sql`select set_config('opengeni.session_opening_search_pattern', ${pattern}, true)`,
    );
    await tx.execute(sql.raw(`prepare search_plan as ${statement.query}`));
    try {
      const values = statement.parameters.map((value) => {
        if (typeof value === "string") return sql.raw(`'${value.replaceAll("'", "''")}'`);
        if (typeof value === "number" && Number.isFinite(value)) return sql.raw(String(value));
        if (typeof value === "boolean") return value ? sql`true` : sql`false`;
        if (value === null) return sql`null`;
        throw new Error("Unexpected bound value in test query");
      });
      const explained = await tx.execute(
        sql`explain (analyze, format json) execute search_plan(${sql.join(values, sql`, `)})`,
      );
      return (explained[0]!["QUERY PLAN"] as [{ Plan: Node }])[0].Plan;
    } finally {
      await tx.execute(sql`deallocate search_plan`);
    }
  });
}

test(
  "concurrent literal searches avoid scanning the opening text of every chat",
  async () => {
    const largest = await workspace(0);
    // Match an upgrade: bulk-load legacy rows first and build the GIN index
    // once, instead of charging the read benchmark for 28k incremental inserts.
    if (benchmark) await fixture.admin`drop index session_opening_search_trgm_idx`;
    await seed(largest, benchmark ? 8_640 : 2_500, benchmark ? 880 : 40);
    const workspaces = [largest];
    for (let i = 1; i < (benchmark ? 24 : 4); i++) {
      const next = await workspace(i);
      workspaces.push(next);
      await seed(next, benchmark ? 850 : 50, 2);
    }
    if (benchmark) {
      await fixture.admin`create index session_opening_search_trgm_idx
      on session_opening_search using gin (workspace_id, document gin_trgm_ops)`;
    }
    await fixture.admin`analyze session_opening_search`;
    await fixture.admin`analyze sessions`;
    await fixture.admin`analyze session_event_cursors`;

    const q = "deploy OWNER_UNDER";
    const a = await search(largest, q);
    expect(a.page.sessions).toHaveLength(6);
    expect(a.page.nextCursor).not.toBeNull();
    const b = await search(largest, q, a.page.nextCursor!);
    const firstIds = a.page.sessions.map((row) => row.id);
    const bIds = b.page.sessions.map((row) => row.id);
    expect(bIds.every((id) => !firstIds.includes(id))).toBe(true);
    expect((await search(largest, "zöL% \\OWNER_under")).page.sessions.map((s) => s.id)).toEqual(
      firstIds,
    );
    expect((await search(largest, "Zöl_ owner_under")).page.sessions).toEqual([]);

    for (const mode of ["force_custom_plan", "force_generic_plan"] as const) {
      const plan = nodes(await explain(largest, a.statement, "%OWNER\\_UNDER%", mode));
      const index = plan.find((node) => node["Index Name"] === "session_opening_search_trgm_idx");
      // Small fixtures can legitimately be cheaper to read by workspace key.
      // Require GIN on the production-sized fixture, not on a planner tie.
      if (benchmark) {
        expect(index?.["Actual Rows"] ?? 0).toBeGreaterThan(0);
        expect(index?.["Actual Rows"] ?? Infinity).toBeLessThan(1200);
      }
      expect(a.statement.query).toContain("session_opening_search");
      expect(
        plan.find((node) => node["Relation Name"] === "session_opening_search")?.["Actual Rows"],
      ).toBeLessThan(100);
    }

    const concurrent = 16;
    const burstWorkspaces = workspaces.slice(0, 4);
    const fanOut = (query: string, allInLargest: boolean, count: number) =>
      Promise.all(
        Array.from({ length: count }, (_, i) =>
          search(allInLargest ? largest : burstWorkspaces[i % burstWorkspaces.length]!, query),
        ),
      );
    const burst = await fanOut(q, false, concurrent);
    expect(burst[0]!.page.sessions.map((row) => row.id)).toEqual(firstIds);
    const absentTerm = "unmatched-warehouse-marker";
    const absent = await fanOut(absentTerm, true, benchmark ? concurrent : 1);
    expect(absent.every((run) => run.page.sessions.length === 0)).toBe(true);
    const short = await search(largest, "r");
    expect(short.page.sessions).toHaveLength(6);
    expect(short.statement.query).not.toContain("session_opening_search");
    expect(short.statement.query).toContain("join lateral");
    const shortAcrossArchives = await search(largest, "r", undefined, "all");
    expect(shortAcrossArchives.page.sessions.map((row) => row.id)).toEqual(
      short.page.sessions.map((row) => row.id),
    );
    expect(shortAcrossArchives.statement.query).toContain("join lateral");

    // An unrelated subject cannot read the workspace's opening-text index,
    // even when the pattern GUC is set directly.
    const visibilitySql = sql`select session_id as id from session_opening_search
    where workspace_id = ${largest.workspaceId}::uuid`;
    const ownerRead = (asSubject: string) =>
      withWorkspaceSubjectRls(client.db, largest.workspaceId, asSubject, async (tx) => {
        await tx.execute(
          sql`select set_config('opengeni.session_opening_search_pattern', '%deploy%', true)`,
        );
        return tx.execute<{ id: string }>(visibilitySql);
      });
    expect(await ownerRead(subject)).not.toEqual([]);
    const denied = await withWorkspaceSubjectRls(
      client.db,
      workspaces[1]!.workspaceId,
      otherSubject,
      async (tx) => {
        await tx.execute(
          sql`select set_config('opengeni.session_opening_search_pattern', '%deploy%', true)`,
        );
        return tx.execute<{ id: string }>(visibilitySql);
      },
    );
    expect(denied).toEqual([]);

    // The index is the activation boundary for rolling installs. A new API
    // binary must preserve exact results even while backfill is in progress.
    await fixture.admin`drop index session_opening_search_trgm_idx`;
    const legacy = await fanOut(q, false, benchmark ? concurrent : 1);
    for (const [i, run] of legacy.entries()) {
      expect(run.statement.query).not.toContain("session_opening_search");
      expect(run.page).toEqual(burst[i]!.page);
    }
    const legacyAbsent = await fanOut(absentTerm, true, benchmark ? concurrent : 1);
    for (const [i, run] of legacyAbsent.entries()) {
      expect(run.statement.query).not.toContain("session_opening_search");
      expect(run.page).toEqual(absent[i]!.page);
    }
    if (benchmark) {
      const sample = (samples: typeof burst) =>
        samples.map((v) => Math.round(v.ms)).sort((x, y) => x - y);
      console.info("Search fan-out milliseconds", {
        count: concurrent,
        matchingAcrossWorkspaces: { indexed: sample(burst), withoutIndex: sample(legacy) },
        absentInLargestWorkspace: { indexed: sample(absent), withoutIndex: sample(legacyAbsent) },
      });
    }
  },
  benchmark ? 600_000 : 180_000,
);
