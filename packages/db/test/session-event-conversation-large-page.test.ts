import { afterAll, beforeAll, expect, test } from "bun:test";
import { SESSION_EVENT_STEP_TYPES } from "@opengeni/contracts/session-history";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import type postgres from "postgres";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  listSessionEventPage,
  listSessionEvents,
  SESSION_EVENT_CONVERSATION_PAGE_INDEX_EXCLUDED_TYPES,
  withWorkspaceSubjectRls,
} from "../src";

// A long agent run: almost every row is a tool step that a conversation-first
// page excludes. 100 turns of 1,000 rows each is a 100,000-row session with
// 300 conversation rows and 1,000 presented calls (one every 100 rows).
const TURNS = 100;
const ROWS_PER_TURN = 1000;
const PAGE = 255;

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let driver: postgres.Sql;
let grant: { accountId: string; workspaceId: string; subjectId: string };
let sessionId: string;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-event-conversation-large-page");
  if (!acquired) throw new Error("PostgreSQL required for the large conversation page");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 1 });
  driver = (client.db as unknown as { $client: postgres.Sql }).$client;
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Long agent run",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Long agent run",
    subjectId: `long-run-${suffix}`,
  });
  grant = access.workspaceGrants[0]!;
  const create = () =>
    createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "",
      resources: [],
      tools: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
  sessionId = (await create()).id;
  // Another session written at the same time shares the heap pages, as
  // concurrent sessions do in a real table.
  const neighbour = (await create()).id;
  // Per turn: a prompt, the turn start, model bookkeeping every 10 rows, tool
  // call and output pairs (calls ~0.4 KB, outputs ~1.6 KB, every 20th output
  // ~38 KB and TOASTed), a presented call every 100 rows, then the answer and
  // the turn's end.
  for (let turn = 0; turn < TURNS; turn += 1) {
    await shared.admin.unsafe(
      `insert into session_events (account_id, workspace_id, session_id, turn_id, sequence, type, payload)
       select $1::uuid, $2::uuid, s.session_id, s.turn_id, $5::int + p,
         case
           when p = 1 then 'user.message'
           when p = 2 then 'turn.started'
           when p = $6::int - 1 then 'agent.message.completed'
           when p = $6::int then 'turn.completed'
           when p % 10 = 3 then 'agent.model.request'
           when p % 10 = 2 then 'agent.model.usage'
           when p % 2 = 0 then 'agent.toolCall.created'
           else 'agent.toolCall.output'
         end,
         case
           when p = 1 then jsonb_build_object('text', 'question ' || $5::int)
           when p = $6::int - 1 then jsonb_build_object('text', 'answer ' || $5::int)
           when p in (2, $6::int) then '{}'::jsonb
           when p % 10 = 3 then jsonb_build_object('phase', case when p < 20 then 'started' else 'first_byte' end)
           when p % 10 = 2 then jsonb_build_object('inputTokens', 10)
           when p % 2 = 0 then jsonb_build_object('id', 'call-' || p,
             'name', case when p % 100 = 50 then 'opengeni__sandbox_file_publish' else 'exec_command' end,
             'arguments', repeat(md5(p::text), 12))
           else jsonb_build_object('id', 'call-' || (p - 1),
             'output', repeat(md5(p::text || 'o'), case when p % 20 = 5 then 1200 else 50 end))
         end
       from generate_series(1, $6::int) p
       cross join unnest($3::uuid[], $4::uuid[]) with ordinality as s(session_id, turn_id, n)
       order by p, s.n`,
      [
        grant.accountId,
        grant.workspaceId,
        [sessionId, neighbour],
        [crypto.randomUUID(), crypto.randomUUID()],
        turn * ROWS_PER_TURN,
        ROWS_PER_TURN,
      ],
    );
  }
  // The page also reads sessions: its row-security check looks up the
  // session's row once per row it reads. The inserts' triggers update both
  // session rows every turn, which leaves 200 dead versions, and sessions has
  // no statistics yet. Until a vacuum removes them, the planner checks each
  // row through an index over the whole workspace and walks those versions,
  // 16 to 33 blocks per row instead of 1 to 3; whether autovacuum had reached
  // this database first decided the test. Vacuum and analyze both tables once
  // no snapshot from before the last insert remains (autovacuum analyzes
  // session_events while the inserts run), so every dead version goes. A
  // vacuum's own snapshot holds nothing back, so running vacuums don't count.
  const [current] = await shared.admin<{ marker: string }[]>`
    select xid(pg_current_xact_id())::text as marker`;
  for (let attempt = 0; ; attempt += 1) {
    const holders = await shared.admin<Record<string, unknown>[]>`
      select backend_type, backend_xmin::text as xmin, left(query, 80) as query
      from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and pid not in (select pid from pg_stat_progress_vacuum)
        and age(backend_xmin) > age(${current!.marker}::xid)`;
    if (holders.length === 0) break;
    if (attempt === 600) {
      throw new Error(`A snapshot from the inserts was never released: ${JSON.stringify(holders)}`);
    }
    await Bun.sleep(100);
  }
  await shared.admin.unsafe("vacuum (analyze) session_events, sessions");
}, 600_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Plan = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Subplan Name"?: string;
  "CTE Name"?: string;
  "Actual Loops": number;
  "Actual Rows": number;
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
  Plans?: Plan[];
};
const nodes = (plan: Plan): Plan[] => [plan, ...(plan.Plans ?? []).flatMap(nodes)];
const planBlocks = (plan: Plan): number => plan["Shared Hit Blocks"] + plan["Shared Read Blocks"];

/**
 * Every node that touched a block, indented by depth, with its blocks and its
 * blocks per loop. Blocks include the node's children, and a CTE's blocks
 * also appear under the first scan that reads it.
 */
function planBreakdown(plan: Plan, depth = 0): string[] {
  const blocks = planBlocks(plan);
  const loops = plan["Actual Loops"];
  const name = [
    plan["Node Type"],
    plan["Relation Name"] && `on ${plan["Relation Name"]}`,
    plan["CTE Name"] && `on ${plan["CTE Name"]}`,
    plan["Index Name"] && `using ${plan["Index Name"]}`,
    plan["Subplan Name"] && `(${plan["Subplan Name"]})`,
  ]
    .filter(Boolean)
    .join(" ");
  const perLoop = loops > 0 ? Math.round((blocks / loops) * 10) / 10 : blocks;
  const line = `${"  ".repeat(depth)}${name}: ${blocks} blocks (${perLoop} per loop), loops ${loops}, rows ${plan["Actual Rows"]}`;
  const children = (plan.Plans ?? []).flatMap((child) => planBreakdown(child, depth + 1));
  return blocks === 0 ? [] : [line, ...children];
}

/** What a page over budget needs to be explained: its plan and the tables it read. */
async function overBudgetReport(label: string, root: Plan, budget: number): Promise<string> {
  const tables = await shared.admin<Record<string, unknown>[]>`
    select c.relname, c.relpages, c.reltuples, s.n_live_tup, s.n_dead_tup, s.n_tup_upd,
      s.last_vacuum, s.last_autovacuum, s.last_analyze, s.last_autoanalyze
    from pg_class c join pg_stat_user_tables s on s.relid = c.oid
    where c.relname in ('session_events', 'sessions') order by c.relname`;
  // Backends holding a snapshot, which keeps dead versions in the tables.
  const backends = await shared.admin<Record<string, unknown>[]>`
    select backend_type, state, backend_xmin::text as xmin, left(query, 80) as query
    from pg_stat_activity
    where datname = current_database() and pid <> pg_backend_pid()
      and backend_xmin is not null`;
  return [
    `${label}: ${planBlocks(root)} blocks, budget ${budget}`,
    ...planBreakdown(root),
    ...tables.map((table) => `table ${JSON.stringify(table)}`),
    ...backends.map((backend) => `backend ${JSON.stringify(backend)}`),
  ].join("\n");
}

const pageOptions = (before: number) => ({
  before,
  limit: PAGE,
  direction: "before" as const,
  payloadMode: "full" as const,
  excludeTypes: [...SESSION_EVENT_STEP_TYPES],
  retainPresentedToolCalls: true,
});

/** The page statement the reader builds, captured with its parameters. */
async function capturePage(before: number): Promise<{ text: string; params: unknown[] }> {
  let captured: { text: string; params: unknown[] } | undefined;
  const previous = driver.options.debug;
  try {
    driver.options.debug = (_id, text, params) => {
      if (text.includes("session_event_page_selected")) captured = { text, params: [...params] };
    };
    await withWorkspaceSubjectRls(client.db, grant.workspaceId, grant.subjectId, (tx) =>
      listSessionEventPage(tx, grant.workspaceId, sessionId, pageOptions(before)),
    );
  } finally {
    driver.options.debug = previous;
  }
  if (!captured) throw new Error("The page statement was not captured");
  return captured;
}

const literal = (value: unknown): string => {
  if (value === null) return "null";
  if (typeof value === "number") return String(value);
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  throw new Error("Unexpected query parameter");
};

test("the large session has the expected shape", async () => {
  const [shape] = await shared.admin<
    { total: number; steps: number; presented: number; conversation: number }[]
  >`select count(*)::int as total,
      count(*) filter (where type = any(${[...SESSION_EVENT_STEP_TYPES]}))::int as steps,
      count(*) filter (where tool_name like '%\\_\\_sandbox\\_file\\_publish')::int as presented,
      count(*) filter (where type <> all(${[...SESSION_EVENT_STEP_TYPES]}))::int as conversation
    from session_events where session_id = ${sessionId}`;
  expect(shape).toEqual({
    total: TURNS * ROWS_PER_TURN,
    steps: TURNS * (ROWS_PER_TURN - 4),
    presented: TURNS * 10,
    conversation: TURNS * 4,
  });
  expect([...SESSION_EVENT_CONVERSATION_PAGE_INDEX_EXCLUDED_TYPES].sort()).toEqual(
    [...SESSION_EVENT_STEP_TYPES].sort(),
  );
});

test("a backward conversation page costs the rows it returns, not the steps it skips", async () => {
  // Late, middle and early pages. Each 255-row page spans about 18 turns, so
  // one scan over the session's sequence index would visit ~18,000 rows.
  for (const before of [TURNS * ROWS_PER_TURN + 1, (TURNS * ROWS_PER_TURN) / 2, 2_000]) {
    const page = await withWorkspaceSubjectRls(
      client.db,
      grant.workspaceId,
      grant.subjectId,
      (tx) => listSessionEventPage(tx, grant.workspaceId, sessionId, pageOptions(before)),
    );
    // Exactly the rows of the plain filter, in the same order.
    const expected = await withWorkspaceSubjectRls(
      client.db,
      grant.workspaceId,
      grant.subjectId,
      (tx) =>
        listSessionEvents(tx, grant.workspaceId, sessionId, {
          before,
          limit: PAGE,
          direction: "before",
          excludeTypes: [...SESSION_EVENT_STEP_TYPES],
          retainPresentedToolCalls: true,
        }),
    );
    expect(page.events.map((event) => event.id)).toEqual(expected.map((event) => event.id));
    expect(page.events.length).toBe(Math.min(PAGE, expected.length));

    // The statement the reader actually runs, under the restricted role and
    // its row-level security, in both plan modes.
    const query = await capturePage(before);
    const args = query.params.map(literal).join(",");
    for (const mode of ["force_custom_plan", "force_generic_plan"]) {
      await withWorkspaceSubjectRls(client.db, grant.workspaceId, grant.subjectId, async (tx) => {
        await tx.execute(sql.raw(`set local plan_cache_mode=${mode}`));
        await tx.execute(sql.raw(`prepare conversation_page as ${query.text}`));
        try {
          const [result] = await tx.execute(
            sql.raw(`explain (analyze, buffers, format json) execute conversation_page(${args})`),
          );
          const plan = (result as Record<string, any>)["QUERY PLAN"][0];
          const root = plan.Plan as Plan;
          const blocks = planBlocks(root);
          // The page costs 3,200 to 4,030 blocks (13 to 16 per returned row):
          // choosing and assembling the rows, plus the row-security lookup of
          // the session's row for each of about 840 rows read, 1 or 2 blocks
          // each depending on how many pages the two session rows take.
          // Walking the sequence index past the skipped steps cost over 70
          // blocks per returned row.
          const budget = 24 * PAGE;
          const report =
            blocks <= budget
              ? ""
              : await overBudgetReport(`${mode}, before ${before}`, root, budget);
          expect(blocks, report).toBeLessThanOrEqual(budget);
          const indexes = new Set(
            nodes(root)
              .filter((node) => node["Relation Name"] === "session_events")
              .map((node) => node["Index Name"]),
          );
          expect(indexes.has("session_events_conversation_page_v2_idx")).toBe(true);
          expect(indexes.has("session_events_workspace_session_sequence_idx")).toBe(false);
        } finally {
          await tx.execute(sql.raw("deallocate conversation_page"));
        }
      });
    }
  }
}, 300_000);

test("a conversation page reads presented calls without a tool_name and other step types", async () => {
  // Calls written before tool_name existed keep a NULL column; a reader that
  // keeps one step type still gets those rows from their own branch.
  await shared.admin`update session_events set tool_name = null
    where session_id = ${sessionId} and sequence between 99001 and 99500
      and type = 'agent.toolCall.created'`;
  try {
    for (const excludeTypes of [
      [...SESSION_EVENT_STEP_TYPES],
      SESSION_EVENT_STEP_TYPES.filter((type) => type !== "agent.model.request"),
    ]) {
      const read = (paged: boolean) =>
        withWorkspaceSubjectRls(client.db, grant.workspaceId, grant.subjectId, (tx) =>
          paged
            ? listSessionEventPage(tx, grant.workspaceId, sessionId, {
                ...pageOptions(99_700),
                excludeTypes,
              }).then((page) => page.events)
            : listSessionEvents(tx, grant.workspaceId, sessionId, {
                before: 99_700,
                limit: PAGE,
                direction: "before",
                excludeTypes,
                retainPresentedToolCalls: true,
              }),
        );
      const [page, expected] = [await read(true), await read(false)];
      expect(page.map((event) => event.id)).toEqual(expected.map((event) => event.id));
      expect(page.some((event) => event.sequence === 99050)).toBe(true);
    }
  } finally {
    await shared.admin`update session_events set tool_name = payload ->> 'name'
      where session_id = ${sessionId} and type = 'agent.toolCall.created' and tool_name is null`;
  }
}, 120_000);

test("a read of one event type never walks the conversation index", async () => {
  // `type = 'turn.started'` implies `type not in (<steps>)`; were the index
  // predicate provable from it, such a read could walk conversation rows by
  // sequence instead of seeking its type index. Even with every other index
  // on type gone, the planner must not reach for the conversation index.
  const lock = await shared.admin.reserve();
  try {
    await lock`begin`;
    const others = await lock<{ name: string }[]>`
      select indexname as name from pg_indexes
      where tablename = 'session_events' and indexdef ilike '%type%'
        and indexname <> 'session_events_conversation_page_v2_idx'`;
    for (const { name } of others) await lock.unsafe(`drop index "${name}"`);
    await lock`set local enable_seqscan = off`;
    await lock`set local enable_bitmapscan = off`;
    const indexes = async (where: string) => {
      const [row] = await lock.unsafe<{ "QUERY PLAN": [{ Plan: Plan }] }[]>(
        `explain (format json) select id from session_events
          where workspace_id = '${grant.workspaceId}' and session_id = '${sessionId}'
            and ${where} order by sequence desc limit 1`,
      );
      return nodes(row!["QUERY PLAN"][0].Plan).map((node) => node["Index Name"]);
    };
    for (const where of [
      "type = 'turn.started'",
      "type in ('turn.started', 'session.model_settings.updated')",
    ]) {
      expect({
        where,
        used: (await indexes(where)).includes("session_events_conversation_page_v2_idx"),
      }).toEqual({ where, used: false });
    }
    // The page spells the predicate exactly and still reads the index.
    const literals = SESSION_EVENT_CONVERSATION_PAGE_INDEX_EXCLUDED_TYPES.map(
      (type) => `'${type}'`,
    );
    expect(await indexes(`(type collate "C") not in (${literals.join(", ")})`)).toContain(
      "session_events_conversation_page_v2_idx",
    );
  } finally {
    await lock`rollback`;
    lock.release();
  }
}, 120_000);
