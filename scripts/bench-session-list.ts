#!/usr/bin/env bun
import { writeFile } from "node:fs/promises";
import { withWorkspaceSessionActivityRls } from "@opengeni/db";
import { type SQL, sql } from "drizzle-orm";
import { chatReadStack } from "../apps/api/test/fixtures/chat-read-stack";

/**
 * The console rail's session reads in a large workspace, through the real HTTP
 * route with the restricted database role. The fixture has about two thousand
 * chats and fourteen thousand sub-chats: most chats have none, a few have
 * hundreds or thousands. Equal response digests before and after a change
 * prove equal results.
 */
const samples = Number(process.env.OPENGENI_BENCH_SAMPLES ?? 40);
const roots = Number(process.env.OPENGENI_BENCH_ROOTS ?? 1_900);
const smallWorkspaces = Number(process.env.OPENGENI_BENCH_SMALL_WORKSPACES ?? 2_000);
const fixture = await chatReadStack();
const { workspace, identity } = fixture;
const accountId = fixture.session.accountId;

/** The same id for the same name in every run, as a well-formed version 4 UUID. */
const chatId = (name: SQL) =>
  sql`overlay(overlay(md5(${name}) placing '4' from 13) placing '8' from 17)::uuid`;

async function seed() {
  await withWorkspaceSessionActivityRls(fixture.client.db, workspace.id, async (tx) => {
    await tx.execute(sql`
      with sizes as (
        -- The largest trees first, then the long tail: a power law close to a
        -- workspace whose agents delegate most of their work.
        select ordinal, case when ordinal <= 600
          then ceil(2700 / power(ordinal, 1.05))::int else 0 end as size
        from generate_series(1, ${roots}::int) ordinal
      ), roots as materialized (
        select ${chatId(sql`'root' || ordinal`)} as id, ordinal, size from sizes
      ), generated as (
        select id, id as root_id, null::uuid as parent_id, ordinal, 0 as child from roots
        union all
        -- One sub-chat in five hangs below the sub-chat before it.
        select ${chatId(sql`'child' || roots.ordinal || ':' || child`)}, roots.id,
          case when child % 5 = 0
            then ${chatId(sql`'child' || roots.ordinal || ':' || (child - 1)`)} else roots.id end,
          roots.ordinal, child
        from roots cross join lateral generate_series(1, roots.size) child
      )
      insert into sessions(id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy,
        parent_session_id, root_session_id, status, metadata, title, created_at)
      select id, ${accountId}, ${workspace.id}, repeat('Example message ', 60), 'gpt-5', 'medium',
        'standard', 'none', id, jsonb_build_object('mode','explicit','inheritedFromSessionId',null),
        parent_id, root_id,
        case when child = 0 then 'idle' when child % 4 = 0 then 'cancelled'
          when child % 19 = 0 then 'failed' else 'idle' end,
        jsonb_build_object('ordinal', ordinal), 'Chat ' || ordinal,
        timestamptz '2026-01-01' + ordinal * interval '1 minute' + child * interval '1 second'
      from generated
    `);
  });
  // Two thirds of the small chats are archived, as a tree.
  await withWorkspaceSessionActivityRls(fixture.client.db, workspace.id, async (tx) => {
    await tx.execute(sql`
      update sessions set archived_at = now()
      where workspace_id = ${workspace.id} and (metadata->>'ordinal')::int > 600`);
  });
  const { admin } = fixture.shared;
  await admin`
    insert into session_pins(account_id, workspace_id, subject_id, session_id,
      pinned, pinned_at, acknowledged_sequence, actively_working)
    select account_id, workspace_id, ${identity.subjectId}, id,
      parent_session_id is null and (metadata->>'ordinal')::int % 6 = 1
        and (metadata->>'ordinal')::int <= 540,
      case when parent_session_id is null and (metadata->>'ordinal')::int % 6 = 1
        and (metadata->>'ordinal')::int <= 540
        then timestamptz '2026-01-01' + (metadata->>'ordinal')::int * interval '1 minute' end,
      0, false
    from sessions where workspace_id = ${workspace.id} and metadata ? 'ordinal'
      and hashtext(id::text) % 3 <> 0`;
  const [example] = await admin<{ id: string }[]>`
    select session_id as id from session_pins where workspace_id = ${workspace.id} limit 1`;
  const pinnedExample = example!.id;
  // Beside it, many small workspaces: the average workspace the planner sees is
  // far smaller than this one, as in a deployment with many customers.
  await admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      create temporary table bench_small on commit drop as
      select gen_random_uuid() as id, ordinal from generate_series(1, ${smallWorkspaces}) ordinal`;
    const copyOf = async (table: string, replacements: Record<string, string>) => {
      const columns = await tx<{ name: string }[]>`
        select attname as name from pg_attribute
        where attrelid = ${table}::regclass and attnum > 0 and not attisdropped
          and attgenerated = ''`;
      return {
        names: columns.map(({ name }) => `"${name}"`).join(", "),
        values: columns.map(({ name }) => replacements[name] ?? `source."${name}"`).join(", "),
      };
    };
    const workspaceCopy = await copyOf("workspaces", {
      id: "small.id",
      external_id: "small.id::text",
      name: "small.id::text",
      slug: "small.id::text",
    });
    await tx.unsafe(
      `insert into workspaces(${workspaceCopy.names}) select ${workspaceCopy.values}
       from bench_small small cross join workspaces source where source.id = $1`,
      [workspace.id],
    );
    // Four chats each, with the cursor and personal rows of their own. Each
    // belongs to another person: the average person the planner sees has a
    // handful of personal rows, the one who reads this workspace thousands.
    const chat = "md5(small.id::text || copies.copy)::uuid";
    for (const table of ["sessions", "session_event_cursors", "session_pins"]) {
      const copy = await copyOf(table, {
        ...(table === "sessions"
          ? { id: chat, root_session_id: chat, sandbox_group_id: chat, parent_session_id: "null" }
          : { session_id: chat }),
        ...(table === "session_pins"
          ? { id: "gen_random_uuid()", subject_id: "'user:' || small.id::text" }
          : {}),
        workspace_id: "small.id",
      });
      await tx.unsafe(
        `insert into ${table}(${copy.names}) select ${copy.values}
         from bench_small small cross join generate_series(1, 4) copies(copy)
         cross join lateral (select * from ${table} source where source.workspace_id = $1
           ${table === "sessions" ? "" : "and source.session_id = $2"} limit 1) source`,
        table === "sessions" ? [workspace.id] : [workspace.id, pinnedExample],
      );
    }
  });
  for (const table of ["sessions", "session_pins", "session_event_cursors"])
    await admin.unsafe(`vacuum analyze ${table}`);
}

const list = (query: Record<string, string>) =>
  `/v1/workspaces/${workspace.id}/sessions?${new URLSearchParams({
    view: "page",
    projection: "summary",
    ...query,
  })}`;
const longPage = {
  parentSessionId: "null",
  includePinned: "false",
  scheduledRuns: "group",
  archiveStatus: "active",
  sortBy: "updatedAt",
};
const paths = {
  "root page with totals": list({
    limit: "4",
    parentSessionId: "null",
    includePinned: "false",
    includeTotals: "true",
    siteConversations: "group",
    scheduledRuns: "group",
    archiveStatus: "active",
    sortBy: "updatedAt",
  }),
  pins: list({ limit: "1", pinsOnly: "true", siteConversations: "include" }),
  // One project's rows, as the rail pages them; the totals come with the root page.
  "project window": list({
    limit: "4",
    parentSessionId: "null",
    channelId: "null",
    includePinned: "false",
    scheduledRuns: "group",
    archiveStatus: "active",
    sortBy: "updatedAt",
  }),
  archived: list({
    limit: "50",
    parentSessionId: "null",
    includePinned: "false",
    archiveStatus: "archived",
  }),
  "50 rows": list({ ...longPage, limit: "50" }),
  "100 rows": list({ ...longPage, limit: "100" }),
};
/** What a console's open rail reads together. */
const rail = [
  paths["root page with totals"],
  paths.pins,
  ...Array(3).fill(paths["project window"]),
];

const quantile = (values: number[], q: number) =>
  [...values].sort((a, b) => a - b)[Math.max(0, Math.ceil(values.length * q) - 1)]!;

async function read(path: string) {
  const started = performance.now();
  const response = await fixture.app.request(path, { headers: fixture.headers });
  const body = await response.text();
  if (response.status !== 200) throw new Error(`${path}: ${response.status} ${body}`);
  return { ms: performance.now() - started, body };
}

try {
  await seed();
  const rows: Record<string, string | number>[] = [];
  for (const [name, path] of Object.entries(paths)) {
    // The first reads fill the pool, as after a deploy.
    const cold = (await Promise.all(Array.from({ length: 10 }, () => read(path)))).map((r) => r.ms);
    const ms: number[] = [];
    const statements: number[] = [];
    const cpu = process.cpuUsage();
    let body = "";
    for (let sample = 0; sample < samples; sample++) {
      fixture.statements.length = 0;
      const result = await read(path);
      ms.push(result.ms);
      statements.push(fixture.statements.length);
      body = result.body;
    }
    const used = process.cpuUsage(cpu);
    rows.push({
      read: name,
      coldBurstP50Ms: quantile(cold, 0.5),
      p50Ms: quantile(ms, 0.5),
      p95Ms: quantile(ms, 0.95),
      apiCpuMs: (used.user + used.system) / 1000 / samples,
      statements: quantile(statements, 0.5),
      bytes: body.length,
      digest: new Bun.CryptoHasher("sha256")
        // Ids and times the fixture cannot fix are left out of the digest.
        .update(
          body
            .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, "<id>")
            .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>"),
        )
        .digest("hex")
        .slice(0, 16),
    });
  }
  // A console that opens or refreshes its rail sends its reads together.
  const opens: number[] = [];
  const cpu = process.cpuUsage();
  for (let sample = 0; sample < samples; sample++) {
    const started = performance.now();
    await Promise.all(rail.map(read));
    opens.push(performance.now() - started);
  }
  const used = process.cpuUsage(cpu);
  rows.push({
    read: "all five at once",
    p50Ms: quantile(opens, 0.5),
    p95Ms: quantile(opens, 0.95),
    apiCpuMs: (used.user + used.system) / 1000 / samples,
  });
  if (process.argv[2]) await writeFile(process.argv[2], `${JSON.stringify(rows, null, 2)}\n`);
  console.table(rows);
} finally {
  await fixture.close();
}
