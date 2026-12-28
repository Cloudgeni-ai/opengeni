import { afterAll, beforeAll, expect, test } from "bun:test";

import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { sql, type SQL } from "drizzle-orm";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  listSessionEntriesForSubject,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectRls,
  type Database,
} from "../src";

let shared: SharedTestDatabase;
let driver: postgres.Sql;
let client: ReturnType<typeof createDb>;
let db: Database;
type Statement = { query: string; parameters: unknown[] };
let captured: Statement | undefined;
let statements: Statement[] = [];

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-list-totals-plan");
  if (!acquired) throw new Error("Application-role PostgreSQL plan fixture unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 1 });
  db = client.db;
  driver = (db as unknown as { $client: postgres.Sql }).$client;
  driver.options.debug = (_id, query, parameters) => {
    statements.push({ query, parameters });
    if (query.includes("root_attention as")) captured = { query, parameters };
  };
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  Alias?: string;
  "CTE Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: PlanNode[];
};

test("shallow workspace totals only read cursors contributing to unarchived groups", async () => {
  const identity = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "test",
    accountExternalId: identity,
    accountName: "Shallow totals",
    workspaceExternalSource: "test",
    workspaceExternalId: identity,
    workspaceName: "Shallow totals",
    subjectId: `shallow-totals-${identity}`,
  });
  const grant = access.workspaceGrants[0]!;
  const roots = 1000;
  const archivedRoots = 650;
  const childrenPerRoot = 7;
  await withWorkspaceSessionActivityRls(db, grant.workspaceId, async (tx) => {
    await tx.execute(sql`
      with roots as materialized (
        select gen_random_uuid() id, ordinal from generate_series(1, ${roots}) ordinal
      ), generated as (
        select id, id as root_id, null::uuid parent_id, ordinal from roots
        union all
        select gen_random_uuid(), roots.id, roots.id, roots.ordinal
          from roots cross join generate_series(1, ${childrenPerRoot}) child
      )
      insert into sessions(id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy,
        parent_session_id, root_session_id, status, metadata)
      select id, ${grant.accountId}, ${grant.workspaceId}, 'Shallow fixture', 'test-model', 'medium',
        'standard', 'none', id, jsonb_build_object('mode','explicit','inheritedFromSessionId',null),
        parent_id, root_id, 'idle', jsonb_build_object('ordinal', ordinal) from generated
    `);
  });
  // Archiving a chat archives its whole tree.
  await withWorkspaceSessionActivityRls(db, grant.workspaceId, async (tx) => {
    await tx.execute(sql`
      update sessions set archived_at = now()
      where workspace_id = ${grant.workspaceId}
        and (metadata->>'ordinal')::int <= ${archivedRoots}
    `);
  });
  await shared.admin`insert into session_pins(account_id, workspace_id, subject_id, session_id,
    pinned, pinned_at, acknowledged_sequence, actively_working)
    select account_id, workspace_id, ${grant.subjectId}, id, false, null, 0, false
    from sessions where workspace_id=${grant.workspaceId}`;
  // A generic plan estimates average workspace/subject cardinalities. One
  // populated workspace hides the bad nested-loop choice made when a large
  // workspace shares a database with many small ones.
  for (let ordinal = 0; ordinal < 100; ordinal++) {
    const background = await bootstrapWorkspace(db, {
      accountExternalSource: "test",
      accountExternalId: identity,
      accountName: "Shallow totals",
      workspaceExternalSource: "test",
      workspaceExternalId: `${identity}-${ordinal}`,
      workspaceName: "Small background workspace",
      subjectId: `background-${identity}-${ordinal}`,
    });
    const other = background.workspaceGrants[0]!;
    const session = await createSession(db, {
      accountId: other.accountId,
      workspaceId: other.workspaceId,
      initialMessage: "Small workspace fixture",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    await shared.admin`insert into session_pins(account_id, workspace_id, subject_id, session_id,
      pinned, pinned_at) values (${other.accountId}, ${other.workspaceId}, ${other.subjectId},
      ${session.id}, false, null)`;
  }
  await shared.admin`analyze sessions`;
  await shared.admin`analyze session_pins`;
  await shared.admin`analyze session_event_cursors`;
  const contributing = (roots - archivedRoots) * (childrenPerRoot + 1);
  const iterations = process.env.OPENGENI_BENCH_SESSION_LIST === "1" ? 6 : 2;
  for (let iteration = 0; iteration < iterations; iteration++) {
    const page = await listSessionEntriesForSubject(db, grant.workspaceId, {
      subjectId: grant.subjectId,
      parentSessionId: null,
      limit: 1,
      includeTotals: true,
      includePinned: false,
    });
    expect(page.totals?.groups[0]).toMatchObject({ total: contributing, unread: 0, activeWork: 0 });
    const query = captured;
    if (!query) throw new Error("Exact totals query was not captured");
    await withWorkspaceSubjectRls(db, grant.workspaceId, grant.subjectId, async (tx) => {
      const mode = iteration % 2 === 0 ? "force_custom_plan" : "force_generic_plan";
      const { rows: totals, plans } = await executePrepared(tx, mode, query);
      const groups = totals[0]?.groups as Array<{ total: number }> | undefined;
      expect(groups?.[0]?.total).toBe(contributing);
      if (process.env.OPENGENI_BENCH_SESSION_LIST === "1")
        console.log(JSON.stringify({ fixture: "shallow-plan", mode, plan: plans }));
      let cursorRows = 0;
      let sessionRows = 0;
      let childRows = 0;
      let personalRows = 0;
      let personalBlocks = 0;
      let mostRows = 0;
      function walk(node: PlanNode) {
        mostRows = Math.max(mostRows, node["Actual Rows"] * node["Actual Loops"]);
        if (node["Relation Name"] === "session_pins" || node["CTE Name"] === "personal_state")
          personalRows += node["Actual Rows"] * node["Actual Loops"];
        if (node["Relation Name"] === "session_pins")
          personalBlocks += (node["Shared Hit Blocks"] ?? 0) + (node["Shared Read Blocks"] ?? 0);
        if (node["Relation Name"] === "session_event_cursors")
          cursorRows += node["Actual Rows"] * node["Actual Loops"];
        if (node["Relation Name"] === "sessions")
          sessionRows += node["Actual Rows"] * node["Actual Loops"];
        if (node["Relation Name"] === "sessions" && node.Alias === "child")
          childRows += node["Actual Rows"] * node["Actual Loops"];
        node.Plans?.forEach(walk);
      }
      walk(plans[0]!.Plan);
      console.log(
        JSON.stringify({
          fixture: "shallow",
          mode,
          iteration,
          contributing,
          cursorRows,
          sessionRows,
          childRows,
          personalRows,
          personalBlocks,
          mostRows,
          executionMs: plans[0]!["Execution Time"],
        }),
      );
      // No step repeats the workspace once per root, an aggregate or sort over
      // the materialized tree included.
      expect(mostRows).toBeLessThanOrEqual(roots * (childrenPerRoot + 1) * 2);
      expect(cursorRows).toBe(contributing);
      // Root filtering must happen before materializing descendants. Archived
      // trees cannot contribute, even though their children remain visible.
      expect(childRows).toBe((roots - archivedRoots) * childrenPerRoot);
      expect(personalRows).toBeLessThanOrEqual(roots * (childrenPerRoot + 1) * 5);
      // An index scan can still walk an entire workspace range while returning
      // one row. Bound its buffer work too, not just its output cardinality.
      expect(personalBlocks).toBeLessThanOrEqual(roots * (childrenPerRoot + 1) * 8);
      expect(sessionRows).toBeLessThanOrEqual(roots * (childrenPerRoot + 1) + contributing);
    });
  }
  // The page's own reads take the chats it lists by key. Planned for the average
  // workspace, a plain join or EXISTS read every sub-chat of this large one.
  statements = [];
  await listSessionEntriesForSubject(db, grant.workspaceId, {
    subjectId: grant.subjectId,
    parentSessionId: null,
    limit: 5,
    includePinned: false,
  });
  const keyed = {
    "child probe": statements.find(({ query }) => query.includes("select listed.id")),
    ancestry: statements.find(({ query }) => query.includes("ancestry as (")),
  };
  for (const [name, statement] of Object.entries(keyed)) {
    if (!statement) throw new Error(`The page's ${name} query was not captured`);
    await withWorkspaceSubjectRls(db, grant.workspaceId, grant.subjectId, async (tx) => {
      const { plans } = await executePrepared(tx, "force_generic_plan", statement);
      let sessionRows = 0;
      const walk = (node: PlanNode) => {
        if (node["Relation Name"] === "sessions")
          sessionRows += node["Actual Rows"] * node["Actual Loops"];
        node.Plans?.forEach(walk);
      };
      walk(plans[0]!.Plan);
      expect({ name, sessionRows: sessionRows <= 20 }).toEqual({ name, sessionRows: true });
    });
  }
  // Archived sorts every archived chat before its limit, and long pages look up
  // many rows. No statement may reread the workspace, or this person's rows,
  // for each chat; rows a filter throws away were read too.
  const pages = {
    archived: { archiveStatus: "archived", limit: 50 },
    "50 rows": { limit: 50 },
    "100 rows": { limit: 100 },
    "100 rows, folded": { limit: 100, scheduledRuns: "group" },
  } as const;
  for (const [name, options] of Object.entries(pages)) {
    statements = [];
    await listSessionEntriesForSubject(db, grant.workspaceId, {
      subjectId: grant.subjectId,
      parentSessionId: null,
      includePinned: false,
      ...options,
    });
    const reads = statements.filter(({ query }) => /\b(?:from|join) "sessions"/.test(query));
    expect(reads.length).toBeGreaterThan(3);
    for (const statement of reads) {
      await withWorkspaceSubjectRls(db, grant.workspaceId, grant.subjectId, async (tx) => {
        const { plans } = await executePrepared(tx, "force_generic_plan", statement);
        let most = { read: 0, node: "" };
        const walk = (node: PlanNode) => {
          const rows = node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0);
          const read = rows * node["Actual Loops"];
          if (read > most.read) most = { read, node: node.Alias ?? node["Node Type"] };
          node.Plans?.forEach(walk);
        };
        walk(plans[0]!.Plan);
        expect({
          name,
          query: statement.query.slice(0, 200),
          most,
          bounded: most.read <= roots * (childrenPerRoot + 1) * 2,
        }).toMatchObject({ bounded: true });
      });
    }
  }
  // What the chats that changed add is found from each chat upwards. Among
  // thousands of small workspaces the planner expects a few chats in each, and
  // could read this whole one instead of the chats it needs.
  await shared.admin`alter table sessions alter column workspace_id set (n_distinct = -0.3)`;
  await shared.admin`analyze sessions`;
  const changed = await shared.admin<{ id: string }[]>`
    select id from sessions where workspace_id = ${grant.workspaceId}
      and parent_session_id is not null and archived_at is null limit 10`;
  statements = [];
  await listSessionEntriesForSubject(db, grant.workspaceId, {
    subjectId: grant.subjectId,
    parentSessionId: null,
    limit: 1,
    includePinned: false,
    includeTotals: true,
    counts: { after: new Date().toISOString(), changed: changed.map(({ id }) => id), trees: [] },
  });
  const upwards = statements.find(({ query }) => query.includes("upwards(chat_id"));
  await withWorkspaceSubjectRls(db, grant.workspaceId, grant.subjectId, async (tx) => {
    const { plans } = await executePrepared(tx, "force_generic_plan", upwards!);
    let read = 0;
    const walk = (node: PlanNode) => {
      const rows = node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0);
      if (node["Relation Name"]) read += rows * node["Actual Loops"];
      node.Plans?.forEach(walk);
    };
    walk(plans[0]!.Plan);
    expect(read).toBeLessThanOrEqual(changed.length * 15);
  });
  if (process.env.OPENGENI_BENCH_SESSION_LIST === "1") {
    const [size] =
      await shared.admin`select pg_relation_size('session_pins_session_subject_idx')::int as bytes`;
    console.log(
      JSON.stringify({ fixture: "personal-state-index", rows: 8100, bytes: size!.bytes }),
    );
  }
}, 180_000);

test("complete totals keep base-table work bounded across deep trees and populated personal state", async () => {
  const identity = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "test",
    accountExternalId: identity,
    accountName: "Synthetic totals plans",
    workspaceExternalSource: "test",
    workspaceExternalId: identity,
    workspaceName: "Synthetic totals plans",
    subjectId: `totals-plan-${identity}`,
  });
  const grant = access.workspaceGrants[0]!;
  await shared.admin`update workspaces set settings=settings || jsonb_build_object('maxNestedAgentDepth',64)
    where id=${grant.workspaceId}`;
  const createRoot = () =>
    createSession(db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "Synthetic deep tree",
      resources: [],
      metadata: {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
  const root = await createRoot();
  const cycleA = await createRoot();
  const cycleB = await createRoot();
  // Simulate disconnected corrupt legacy edges. Normal writers reject these;
  // neither node is parentless, so UNION ALL must never enter their cycle.
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role=replica`;
    await tx`update sessions set parent_session_id=${cycleB.id} where id=${cycleA.id}`;
    await tx`update sessions set parent_session_id=${cycleA.id} where id=${cycleB.id}`;
  });
  const generatedCount = 8192;
  await withWorkspaceSessionActivityRls(db, grant.workspaceId, async (tx) => {
    await tx.execute(sql`
      with generated as materialized (
        select gen_random_uuid() id, ordinal from generate_series(1, ${generatedCount}) ordinal
      )
      insert into sessions(id,account_id,workspace_id,initial_message,model,reasoning_effort,
        latency_mode,sandbox_backend,sandbox_group_id,tool_policy,parent_session_id,root_session_id,status)
      select generated.id,${grant.accountId},${grant.workspaceId},'Synthetic plan node',
        'test-model','medium','standard','none',generated.id,
        jsonb_build_object('mode','explicit','inheritedFromSessionId',null),
        case when ordinal between 2 and 32 then
          (select ancestor.id from generated ancestor where ancestor.ordinal=generated.ordinal-1)
          when ordinal<=4096 then ${root.id}::uuid else null end,
        case when ordinal<=4096 then ${root.id}::uuid else generated.id end,
        case when ordinal=32 then 'requires_action' else 'idle' end
      from generated
    `);
  });
  // Populate every personal-state row: an empty subject/workspace range hides
  // a repeated full-range scan at each node. Writes stay in the disposable DB.
  await shared.admin`insert into session_pins(account_id,workspace_id,subject_id,session_id,
    pinned,pinned_at,archived,acknowledged_sequence,actively_working)
    select account_id,workspace_id,${grant.subjectId},id,false,null,false,0,false
    from sessions where workspace_id=${grant.workspaceId}`;
  await shared.admin`analyze sessions`;
  await shared.admin`analyze session_pins`;
  await shared.admin`analyze session_event_cursors`;

  const scopes =
    process.env.OPENGENI_BENCH_SESSION_LIST === "1"
      ? [false, true, false, true, false, true]
      : [false, true];
  for (const scoped of scopes) {
    const page = await listSessionEntriesForSubject(db, grant.workspaceId, {
      subjectId: grant.subjectId,
      parentSessionId: null,
      limit: 1,
      includeTotals: true,
      includePinned: false,
      ...(scoped
        ? {
            authorizationScope: {
              kind: "scoped" as const,
              rootSessionIds: [root.id],
              sessionIds: [],
            },
          }
        : {}),
    });
    expect(page.totals?.needsYouCount).toBe(1);
    expect(page.totals?.groups[0]).toMatchObject({
      total: scoped ? 4097 : generatedCount + 1,
      attention: 1,
      unread: 0,
      activeWork: 0,
    });
    expect(page.sessions).toHaveLength(1);
    const query = captured;
    if (!query) throw new Error("Exact totals query was not captured");
    await withWorkspaceSubjectRls(db, grant.workspaceId, grant.subjectId, async (tx) => {
      const posture = await tx.execute(sql`
        select rolsuper,rolbypassrls,relrowsecurity,relforcerowsecurity
        from pg_roles cross join pg_class where rolname=current_user and pg_class.oid='sessions'::regclass
      `);
      expect(posture[0]).toMatchObject({
        rolsuper: false,
        rolbypassrls: false,
        relrowsecurity: true,
        relforcerowsecurity: true,
      });
      const result = await tx.execute(explainStatement(query.query, query.parameters));
      const plans = result[0]?.["QUERY PLAN"] as { Plan: PlanNode }[] | undefined;
      const plan = plans?.[0]?.Plan;
      if (!plan) throw new Error("Exact totals query returned no execution plan");
      const visits = { sessions: 0, session_pins: 0, personal_state: 0 };
      function walk(node: PlanNode) {
        const relation = node["Relation Name"];
        if (relation === "sessions" || relation === "session_pins") {
          visits[relation] += node["Actual Rows"] * node["Actual Loops"];
        }
        if (node["CTE Name"] === "personal_state") {
          visits.personal_state += node["Actual Rows"] * node["Actual Loops"];
        }
        node.Plans?.forEach(walk);
      }
      walk(plan);
      if (process.env.OPENGENI_BENCH_SESSION_LIST === "1")
        console.log(JSON.stringify({ scoped, visits, plan: result[0]?.["QUERY PLAN"] }));
      // Bounds guard physical work rather than wall time or a preferred plan
      // shape. Scanning all sessions once per depth violates this by >10x.
      // Sessions are read for roots/descendants and by keyed child-table
      // visibility probes, so a constant small multiple of the workspace.
      expect(visits.sessions).toBeLessThan((generatedCount + 1) * 4);
      expect(visits.session_pins).toBeLessThan((generatedCount + 1) * 3);
      expect(visits.personal_state).toBeLessThan((generatedCount + 1) * 4);
    });
  }

  const [attention] = await shared.admin`select id from sessions
    where workspace_id=${grant.workspaceId} and status='requires_action'`;
  const [leaf] = await shared.admin`select node.id from sessions node
    where node.workspace_id=${grant.workspaceId} and node.parent_session_id=${root.id}
      and not exists (select 1 from sessions child where child.parent_session_id=node.id)
    limit 1`;
  await shared.admin`update session_pins set pinned=true,pinned_at=now()
    where session_id=${attention!.id} and subject_id=${grant.subjectId}`;
  await shared.admin`update session_pins set manually_unread_through=0,actively_working=true
    where session_id in (${root.id},${leaf!.id}) and subject_id=${grant.subjectId}`;
  for (const scoped of [false, true]) {
    const page = await listSessionEntriesForSubject(db, grant.workspaceId, {
      subjectId: grant.subjectId,
      parentSessionId: null,
      limit: 1,
      includeTotals: true,
      includePinned: false,
      ...(scoped
        ? {
            authorizationScope: {
              kind: "scoped" as const,
              rootSessionIds: [root.id],
              sessionIds: [],
            },
          }
        : {}),
    });
    // Pinned paths leave group summaries, but still count toward root attention.
    expect(page.totals?.needsYouCount).toBe(1);
    expect(page.totals?.groups[0]).toMatchObject({
      total: scoped ? 4096 : generatedCount,
      attention: 0,
      unread: 2,
      activeWork: 2,
    });
  }
  await shared.admin`update session_pins set pinned=true,pinned_at=now()
    where session_id=${root.id} and subject_id=${grant.subjectId}`;
  const pinned = await listSessionEntriesForSubject(db, grant.workspaceId, {
    subjectId: grant.subjectId,
    parentSessionId: null,
    limit: 1,
    includeTotals: true,
    includePinned: false,
  });
  expect(pinned.totals?.needsYouCount).toBe(1);
  expect(pinned.totals?.groups[0]).toMatchObject({
    total: 4096,
    attention: 0,
    unread: 0,
    activeWork: 0,
  });
}, 180_000);

test("a pinned tree tells only whether it needs a person, without reading its sub-chats", async () => {
  const identity = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "test",
    accountExternalId: identity,
    accountName: "Pinned totals",
    workspaceExternalSource: "test",
    workspaceExternalId: identity,
    workspaceName: "Pinned totals",
    subjectId: `pinned-totals-${identity}`,
  });
  const grant = access.workspaceGrants[0]!;
  const childrenPerRoot = 500;
  // Five trees; the last sub-chat of each hangs below the one before it.
  const node = (ordinal: string, child: string) =>
    sql`md5(${identity} || ${sql.raw(ordinal)} || ':' || ${sql.raw(child)})::uuid`;
  await withWorkspaceSessionActivityRls(db, grant.workspaceId, async (tx) => {
    await tx.execute(sql`
      insert into sessions(id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy,
        parent_session_id, root_session_id, status)
      select ${node("ordinal", "child")}, ${grant.accountId}, ${grant.workspaceId}, 'Pinned fixture',
        'test-model', 'medium', 'standard', 'none', ${node("ordinal", "child")},
        jsonb_build_object('mode','explicit','inheritedFromSessionId',null),
        case when child = 0 then null when child = ${childrenPerRoot}
          then ${node("ordinal", "(child - 1)")} else ${node("ordinal", "0")} end,
        ${node("ordinal", "0")}, 'idle'
      from generate_series(1, 5) ordinal cross join generate_series(0, ${childrenPerRoot}) child
    `);
  });
  await shared.admin`insert into session_pins(account_id, workspace_id, subject_id, session_id,
      pinned, pinned_at)
    select account_id, workspace_id, ${grant.subjectId}, id, parent_session_id is null,
      case when parent_session_id is null then now() end
    from sessions where workspace_id = ${grant.workspaceId}`;
  for (const table of ["sessions", "session_pins", "session_event_cursors"])
    await shared.admin.unsafe(`analyze ${table}`);
  const chats = await shared.admin<{ id: string; ordinal: number }[]>`
      select leaf.id, row_number() over (order by leaf.id)::int as ordinal
      from sessions leaf join sessions parent on parent.id = leaf.parent_session_id
      where leaf.workspace_id = ${grant.workspaceId} and parent.parent_session_id is not null`;
  expect(chats).toHaveLength(5);
  const leaf = (index: number) => chats[index]!.id;
  const read = async () => {
    const page = await listSessionEntriesForSubject(db, grant.workspaceId, {
      subjectId: grant.subjectId,
      parentSessionId: null,
      limit: 1,
      includeTotals: true,
      includePinned: false,
    });
    expect(page.totals?.groups).toEqual([]);
    return page.totals?.needsYouCount;
  };
  const change = (id: string, fields: Record<string, unknown>) =>
    shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set ${tx(fields)} where id = ${id}`;
    });
  expect(await read()).toBe(0);
  await change(leaf(0), { status: "requires_action" });
  expect(await read()).toBe(1);
  await change(leaf(1), { awaiting_connection_since: new Date() });
  expect(await read()).toBe(2);
  // A connection wait asks only while the chat is idle.
  await change(leaf(1), { status: "running" });
  expect(await read()).toBe(1);
  // A blocked chat's question cannot be answered yet.
  await change(leaf(2), {
    status: "requires_action",
    admission_block: shared.admin.json({
      reason: "database_claim_rejected",
      sqlState: null,
      retryPolicy: "explicit_recheck",
      blockedAt: new Date().toISOString(),
      attemptId: crypto.randomUUID(),
      fence: { lastSequence: 0, controlVersion: 0 },
      previousStatus: "idle",
    }),
  });
  expect(await read()).toBe(1);
  // A corrupt legacy cycle never reaches the root, and the read still ends.
  const [middle] = await shared.admin<{ id: string }[]>`
    select parent_session_id as id from sessions where id = ${leaf(3)}`;
  await change(leaf(3), { status: "requires_action" });
  expect(await read()).toBe(2);
  await change(middle!.id, { parent_session_id: leaf(3) });
  expect(await read()).toBe(1);

  const query = captured;
  if (!query) throw new Error("Exact totals query was not captured");
  await withWorkspaceSubjectRls(db, grant.workspaceId, grant.subjectId, async (tx) => {
    const result = await tx.execute(explainStatement(query.query, query.parameters));
    const plans = result[0]?.["QUERY PLAN"] as { Plan: PlanNode }[];
    let sessionRows = 0;
    const walk = (plan: PlanNode) => {
      if (plan["Relation Name"] === "sessions")
        sessionRows += plan["Actual Rows"] * plan["Actual Loops"];
      plan.Plans?.forEach(walk);
    };
    walk(plans[0]!.Plan);
    expect(sessionRows).toBeLessThan(200);
  });
}, 180_000);

/** Run and explain a captured statement as a prepared one, in one plan mode. */
async function executePrepared(
  tx: Database,
  mode: "force_custom_plan" | "force_generic_plan",
  { query, parameters }: Statement,
) {
  await tx.execute(sql.raw(`set local plan_cache_mode = ${mode}`));
  await tx.execute(sql.raw(`prepare captured_statement as ${query}`));
  // EXECUTE arguments are SQL expressions, not extended-protocol bind
  // parameters. Quote the captured fixture values, never SQL text.
  const literal = (value: unknown): string => {
    if (value === null) return "NULL";
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "number" && Number.isFinite(value)) return String(value);
    if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
    // Quoted, it takes its parameter's type; `array[…]` would always be text[].
    if (Array.isArray(value)) {
      const items = value.map((item) => (item === null ? "NULL" : JSON.stringify(String(item))));
      return literal(`{${items.join(",")}}`);
    }
    throw new Error("Unsupported prepared fixture parameter");
  };
  const argumentsSql = sql.raw(
    parameters.length > 0 ? `(${parameters.map(literal).join(", ")})` : "",
  );
  try {
    const rows = await tx.execute(sql`execute captured_statement${argumentsSql}`);
    const explained = await tx.execute(
      sql`explain (analyze, buffers, format json) execute captured_statement${argumentsSql}`,
    );
    return {
      rows,
      plans: explained[0]?.["QUERY PLAN"] as { Plan: PlanNode; "Execution Time": number }[],
    };
  } finally {
    await tx.execute(sql.raw("deallocate captured_statement")).catch(() => undefined);
  }
}

function explainStatement(query: string, parameters: unknown[]): SQL {
  // Rebind captured parameters through Drizzle; never interpolate their bytes
  // into SQL text. Exercise the production driver's prepared-query settings.
  const fragments = query
    .split(/\$(\d+)/g)
    .map((part, index) => (index % 2 === 0 ? sql.raw(part) : sql`${parameters[Number(part) - 1]}`));
  return sql`explain (analyze,buffers,format json) ${sql.join(fragments, sql``)}`;
}
