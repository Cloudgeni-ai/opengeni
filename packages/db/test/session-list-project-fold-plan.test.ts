import { afterAll, beforeAll, expect, test } from "bun:test";

import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { sql } from "drizzle-orm";
import {
  bootstrapWorkspace,
  createChannel,
  createDb,
  listSessionEntriesForSubject,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectRls,
  type Database,
} from "../src";

let shared: SharedTestDatabase;
let driver: postgres.Sql;
let client: ReturnType<typeof createDb>;
let db: Database;
let captured: { query: string; parameters: unknown[] } | undefined;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-list-project-fold-plan");
  if (!acquired) throw new Error("Application-role PostgreSQL plan fixture unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 1 });
  db = client.db;
  driver = (db as unknown as { $client: postgres.Sql }).$client;
  driver.options.debug = (_id, query, parameters) => {
    if (query.includes("fold_ordinary as materialized")) captured = { query, parameters };
  };
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  Plans?: PlanNode[];
};

async function projectWorkspace(name: string) {
  const identity = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "test",
    accountExternalId: identity,
    accountName: name,
    workspaceExternalSource: "test",
    workspaceExternalId: identity,
    workspaceName: name,
    subjectId: `project-fold-${identity}`,
  });
  const grant = access.workspaceGrants[0]!;
  const project = await createChannel(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    name: "Project",
  });
  return { grant, project };
}

type Grant = Awaited<ReturnType<typeof projectWorkspace>>["grant"];

/** Inserts `automations` x `runsPerAutomation` runs, in `channelId` when given. */
async function insertRuns(
  grant: Grant,
  input: { automations: number; runsPerAutomation: number; channelId?: string; prefix: string },
) {
  await withWorkspaceSessionActivityRls(db, grant.workspaceId, async (tx) => {
    await tx.execute(sql`
      insert into sessions(id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy, root_session_id, status,
        metadata, created_by_kind, created_by_subject_id, created_by_context, channel_id)
      select run.id, ${grant.accountId}, ${grant.workspaceId}, 'Automation run', 'test-model',
        'medium', 'standard', 'none', run.id,
        jsonb_build_object('mode','explicit','inheritedFromSessionId',null), run.id, 'idle',
        jsonb_build_object('scheduledTaskId', run.task), 'service', 'scheduler',
        jsonb_build_object('scheduledTaskId', run.task), ${input.channelId ?? null}::uuid
      from (
        select gen_random_uuid() id, ${input.prefix} || automation task
        from generate_series(1, ${input.automations}) automation
        cross join generate_series(1, ${input.runsPerAutomation}) run
      ) run
    `);
  });
}

/** Inserts `count` ordinary chats in the project in one statement. */
async function insertProjectChats(grant: Grant, channelId: string, count: number) {
  await withWorkspaceSessionActivityRls(db, grant.workspaceId, async (tx) => {
    await tx.execute(sql`
      insert into sessions(id, account_id, workspace_id, initial_message, model,
        reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id, tool_policy,
        root_session_id, status, metadata, channel_id)
      select chat.id, ${grant.accountId}, ${grant.workspaceId}, 'Project chat', 'test-model',
        'medium', 'standard', 'none', chat.id,
        jsonb_build_object('mode','explicit','inheritedFromSessionId',null), chat.id, 'idle',
        '{}'::jsonb, ${channelId}::uuid
      from (select gen_random_uuid() id from generate_series(1, ${count})) chat
    `);
  });
}

/** Lists the folded project page and counts the rows its statement reads. */
async function projectPage(
  grant: Grant,
  channelId: string,
  limit: number,
  options: { sortBy?: "createdAt"; archivedOnly?: boolean } = {},
) {
  await shared.admin`analyze sessions`;
  await shared.admin`analyze session_event_cursors`;
  captured = undefined;
  const page = await listSessionEntriesForSubject(db, grant.workspaceId, {
    subjectId: grant.subjectId,
    parentSessionId: null,
    channelId,
    scheduledRuns: "group",
    includePinned: false,
    limit,
    ...options,
  });
  const query = captured as { query: string; parameters: unknown[] } | undefined;
  if (!query) throw new Error("Folded page query was not captured");

  const result = await withWorkspaceSubjectRls(db, grant.workspaceId, grant.subjectId, (tx) =>
    tx.execute(
      sql`explain (analyze, format json) ${sql.raw(
        query.query.replace(/\$(\d+)/g, (_match, index: string) => {
          const value = query.parameters[Number(index) - 1];
          if (value === null) return "NULL";
          if (typeof value === "boolean") return value ? "true" : "false";
          if (typeof value === "number" && Number.isFinite(value)) return String(value);
          if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
          throw new Error("Unsupported folded page fixture parameter");
        }),
      )}`,
    ),
  );
  const plans = result[0]?.["QUERY PLAN"] as { Plan: PlanNode }[];
  let cursorRows = 0;
  let sessionRows = 0;
  // Rows and index entries read to find the automations' heads: the
  // `distinct on` on the runs' side of the page (the ordinary chats' side is
  // the page's own read).
  let headRows = 0;
  function walk(node: PlanNode, heads: boolean) {
    const rows = node["Actual Rows"] * node["Actual Loops"];
    if (node["Relation Name"] === "session_event_cursors") cursorRows += rows;
    if (node["Relation Name"] === "sessions") sessionRows += rows;
    const inHeads = heads || node["Node Type"] === "Unique";
    // Bitmap index scans count too: two indexes combined still read every
    // project chat's index entry.
    if (
      inHeads &&
      (node["Relation Name"] === "sessions" ||
        node["Relation Name"] === "session_event_cursors" ||
        node["Node Type"] === "Bitmap Index Scan")
    )
      headRows += rows;
    node.Plans?.forEach((child) => walk(child, inHeads));
  }
  walk(plans[0]!.Plan, false);
  return { page, cursorRows, sessionRows, headRows };
}

/**
 * Staging's sidebar reads each project's page with automation runs folded.
 * Projects hold few runs, yet the page walked every automation's runs to find
 * none (about 50,000 buffers and 0.6 s a read in a workspace with 800
 * automations). A project page now takes run heads from the project's own
 * matching runs, so its work follows the project, not the workspace's runs.
 */
test("a folded project page reads the project's chats, not every automation's runs", async () => {
  const { grant, project } = await projectWorkspace("Project fold plan");
  const automations = 200;
  // Runs outside any project, then (newest) the project's chats and one run
  // filed in the project, so the page is short and its bound is open.
  await insertRuns(grant, { automations, runsPerAutomation: 10, prefix: "task-" });
  const chatIds: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const id = crypto.randomUUID();
    chatIds.unshift(id);
    await withWorkspaceSessionActivityRls(db, grant.workspaceId, async (tx) => {
      await tx.execute(sql`
        insert into sessions(id, account_id, workspace_id, initial_message, model,
          reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id, tool_policy,
          root_session_id, status, metadata, channel_id)
        values (${id}, ${grant.accountId}, ${grant.workspaceId}, 'Project chat', 'test-model',
          'medium', 'standard', 'none', ${id},
          jsonb_build_object('mode','explicit','inheritedFromSessionId',null), ${id}, 'idle',
          '{}'::jsonb, ${project.id})
      `);
    });
  }
  const filedRun = crypto.randomUUID();
  await withWorkspaceSessionActivityRls(db, grant.workspaceId, async (tx) => {
    await tx.execute(sql`
      insert into sessions(id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy, root_session_id, status,
        metadata, created_by_kind, created_by_subject_id, created_by_context, channel_id)
      values (${filedRun}, ${grant.accountId}, ${grant.workspaceId}, 'Filed run', 'test-model',
        'medium', 'standard', 'none', ${filedRun},
        jsonb_build_object('mode','explicit','inheritedFromSessionId',null), ${filedRun}, 'idle',
        jsonb_build_object('scheduledTaskId', 'task-1'), 'service', 'scheduler',
        jsonb_build_object('scheduledTaskId', 'task-1'), ${project.id})
    `);
  });

  const { page, cursorRows, sessionRows } = await projectPage(grant, project.id, 50);
  // The automation's run filed here is its row (one run); the rest of its runs
  // and every other automation stay out of the project.
  expect(page.sessions.map((row) => [row.id, row.scheduledRuns?.count ?? null] as const)).toEqual([
    [filedRun, 1],
    ...chatIds.map((id) => [id, null] as const),
  ]);
  // The old walk visited every automation's runs (2,000 cursor rows here);
  // the page needs only the project's few rows and their lookups.
  expect(cursorRows).toBeLessThan(automations);
  expect(sessionRows).toBeLessThan(automations);
}, 180_000);

/**
 * A project can hold thousands of ordinary chats (people file chats there, a
 * Site files all of its new chats there). Finding the project's runs must not
 * read each of them: the runs come from `sessions_channel_scheduled_task_idx`,
 * so the page reads its own chats and the project's few runs.
 */
test("a folded page of a large project reads its runs, not every chat in it", async () => {
  const { grant, project } = await projectWorkspace("Large project fold plan");
  const projectChats = 3_000;
  // The project's runs are older than a full page of chats, so none is shown.
  await insertRuns(grant, {
    automations: 20,
    runsPerAutomation: 1,
    prefix: "filed-",
    channelId: project.id,
  });
  await insertRuns(grant, { automations: 20, runsPerAutomation: 50, prefix: "elsewhere-" });
  await insertProjectChats(grant, project.id, projectChats);

  const { page, headRows } = await projectPage(grant, project.id, 50);
  expect(page.sessions).toHaveLength(50);
  expect(page.sessions.every((row) => (row.scheduledRuns ?? null) === null)).toBe(true);
  // Without the run check on `sessions` the heads read all 3,000 project chats
  // and their cursor rows; without the index, every project chat's entry in
  // `sessions_workspace_channel_idx`. With both, the project's 20 runs.
  expect(headRows).toBeLessThan(200);

  // Whether a chat is archived or pinned must not be priced as a lookup per
  // row: then a creation page sorts every chat in the project instead of
  // reading its first 50 in order, and Archived rereads each root by key.
  const created = await projectPage(grant, project.id, 50, { sortBy: "createdAt" });
  expect(created.page.sessions).toHaveLength(50);
  expect(created.sessionRows).toBeLessThan(500);
  const archived = await projectPage(grant, project.id, 50, { archivedOnly: true });
  expect(archived.page.sessions).toHaveLength(0);
  expect(archived.sessionRows).toBeLessThan(500);
}, 180_000);
