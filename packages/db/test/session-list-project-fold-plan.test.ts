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
  "Relation Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  Plans?: PlanNode[];
};

/**
 * Staging's sidebar reads each project's page with automation runs folded.
 * Projects hold few runs, yet the page walked every automation's runs to find
 * none (about 50,000 buffers and 0.6 s a read in a workspace with 800
 * automations). A project page now takes run heads from the project's own
 * matching runs, so its work follows the project, not the workspace's runs.
 */
test("a folded project page reads the project's chats, not every automation's runs", async () => {
  const identity = crypto.randomUUID();
  const access = await bootstrapWorkspace(db, {
    accountExternalSource: "test",
    accountExternalId: identity,
    accountName: "Project fold plan",
    workspaceExternalSource: "test",
    workspaceExternalId: identity,
    workspaceName: "Project fold plan",
    subjectId: `project-fold-${identity}`,
  });
  const grant = access.workspaceGrants[0]!;
  const project = await createChannel(db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    name: "Project",
  });
  const automations = 200;
  const runsPerAutomation = 10;
  const projectChats = 3;
  // Runs outside any project, then (newest) the project's chats and one run
  // filed in the project, so the page is short and its bound is open.
  await withWorkspaceSessionActivityRls(db, grant.workspaceId, async (tx) => {
    await tx.execute(sql`
      insert into sessions(id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy, root_session_id, status,
        metadata, created_by_kind, created_by_subject_id, created_by_context)
      select run.id, ${grant.accountId}, ${grant.workspaceId}, 'Automation run', 'test-model',
        'medium', 'standard', 'none', run.id,
        jsonb_build_object('mode','explicit','inheritedFromSessionId',null), run.id, 'idle',
        jsonb_build_object('scheduledTaskId', run.task), 'service', 'scheduler',
        jsonb_build_object('scheduledTaskId', run.task)
      from (
        select gen_random_uuid() id, 'task-' || automation task
        from generate_series(1, ${automations}) automation
        cross join generate_series(1, ${runsPerAutomation}) run
      ) run
    `);
  });
  const chatIds: string[] = [];
  for (let index = 0; index < projectChats; index += 1) {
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
  await shared.admin`analyze sessions`;
  await shared.admin`analyze session_event_cursors`;

  captured = undefined;
  const page = await listSessionEntriesForSubject(db, grant.workspaceId, {
    subjectId: grant.subjectId,
    parentSessionId: null,
    channelId: project.id,
    scheduledRuns: "group",
    includePinned: false,
    limit: 50,
  });
  // The automation's run filed here is its row (one run); the rest of its runs
  // and every other automation stay out of the project.
  expect(page.sessions.map((row) => [row.id, row.scheduledRuns?.count ?? null] as const)).toEqual([
    [filedRun, 1],
    ...chatIds.map((id) => [id, null] as const),
  ]);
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
  function walk(node: PlanNode) {
    if (node["Relation Name"] === "session_event_cursors")
      cursorRows += node["Actual Rows"] * node["Actual Loops"];
    if (node["Relation Name"] === "sessions")
      sessionRows += node["Actual Rows"] * node["Actual Loops"];
    node.Plans?.forEach(walk);
  }
  walk(plans[0]!.Plan);
  // The old walk visited every automation's runs (2,000 cursor rows here);
  // the page needs only the project's few rows and their lookups.
  expect(cursorRows).toBeLessThan(automations);
  expect(sessionRows).toBeLessThan(automations);
}, 180_000);
