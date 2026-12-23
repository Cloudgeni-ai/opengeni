import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import type postgres from "postgres";
import {
  createChannel,
  createDb,
  createSession,
  type Database,
  type DbClient,
  decodeSessionListCursor,
  ensureManagedAccessForUser,
  grantWorkspaceAccess,
  listSessionEntriesForSubject,
  listSessionProjectPreviewsForSubject,
  type ListSessionsForSubjectOptions,
  requestSessionArchive,
  SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT,
  setSessionChannel,
  setSessionPin,
  withSessionRlsActorContext,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectRls,
} from "../src/index";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: DbClient;
let db: Database;
type Statement = { query: string; parameters: unknown[] };
let captured: Statement[] = [];

type Workspace = { accountId: string; workspaceId: string };
type Authority = Pick<ListSessionsForSubjectOptions, "subjectId" | "authorizationScope">;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-project-previews");
  if (!shared) {
    if (requireRealDatabase)
      throw new Error("Project previews need PostgreSQL: OPENGENI_REQUIRE_REAL_DB=1");
    return;
  }
  client = createDb(shared.appUrl);
  db = client.db;
  const driver = (db as unknown as { $client: postgres.Sql }).$client;
  driver.options.debug = (_id, query, parameters) => {
    if (/^\s*(select|with)\b/i.test(query) && query.includes('"sessions"'))
      captured.push({ query, parameters });
  };
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function ownerWorkspace(): Promise<{ workspace: Workspace; owner: string }> {
  const userId = crypto.randomUUID();
  const access = await ensureManagedAccessForUser(db, {
    userId,
    email: `${userId}@example.test`,
    name: "Project previews owner",
  });
  const grant = access.workspaceGrants.find(
    (item) => item.workspaceId === access.defaultWorkspaceId,
  )!;
  return {
    workspace: { accountId: grant.accountId, workspaceId: grant.workspaceId },
    owner: grant.subjectId,
  };
}

const project = async (workspace: Workspace, name: string) =>
  (await createChannel(db, { ...workspace, name })).id;

/** The session rows a statement reads for this person, and the indexes it reads them from. */
async function reads(workspace: Workspace, subjectId: string, statement: Statement) {
  const literal = (value: unknown): string => {
    if (value === null) return "NULL";
    if (typeof value === "boolean" || typeof value === "number") return String(value);
    if (Array.isArray(value)) return `'{${value.join(",")}}'`;
    return `'${String(value).replaceAll("'", "''")}'`;
  };
  const text = statement.query.replace(/\$(\d+)/g, (_match, index: string) =>
    literal(statement.parameters[Number(index) - 1]),
  );
  const result = await withWorkspaceSubjectRls(db, workspace.workspaceId, subjectId, (tx) =>
    tx.execute(sql`explain (analyze, format json) ${sql.raw(text)}`),
  );
  type PlanNode = {
    "Relation Name"?: string;
    "Index Name"?: string;
    "Actual Rows": number;
    "Actual Loops": number;
    "Rows Removed by Filter"?: number;
    Plans?: PlanNode[];
  };
  let rows = 0;
  const indexes = new Set<string>();
  const walk = (node: PlanNode) => {
    if (node["Index Name"]) indexes.add(node["Index Name"]);
    if (["sessions", "session_event_cursors"].includes(node["Relation Name"] ?? ""))
      rows += (node["Actual Rows"] + (node["Rows Removed by Filter"] ?? 0)) * node["Actual Loops"];
    node.Plans?.forEach(walk);
  };
  walk((result[0]!["QUERY PLAN"] as { Plan: PlanNode }[])[0]!.Plan);
  return { rows, indexes };
}

/** One transaction each, so creation order is activity order. */
async function chat(
  workspace: Workspace,
  channelId: string | null,
  options: { taskId?: string; onlyMe?: string; parentSessionId?: string } = {},
) {
  const create = async () =>
    await createSession(db, {
      ...workspace,
      initialMessage: "chat",
      resources: [],
      metadata: options.taskId ? { scheduledTaskId: options.taskId } : {},
      model: "test-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      ...(channelId ? { channelId } : {}),
      ...(options.parentSessionId ? { parentSessionId: options.parentSessionId } : {}),
      ...(options.onlyMe
        ? {
            visibility: "user_private" as const,
            subjectId: options.onlyMe,
            createdBy: { kind: "subject" as const, subjectId: options.onlyMe },
          }
        : {}),
      ...(options.taskId && !options.onlyMe
        ? {
            createdBy: { kind: "service" as const, subjectId: "scheduler", label: "Scheduler" },
            createdByContext: { scheduledTaskId: options.taskId },
          }
        : {}),
    });
  if (!options.onlyMe) return (await create()).id;
  const { id } = await withSessionRlsActorContext({ subjectId: options.onlyMe }, create);
  // Only a person can create a private chat; give a run the scheduler's provenance directly.
  const taskId = options.taskId;
  if (taskId)
    await shared!.admin.begin(async (tx) => {
      await tx`
        select set_config('opengeni.account_id', ${workspace.accountId}, true),
          set_config('opengeni.workspace_id', ${workspace.workspaceId}, true),
          pg_advisory_xact_lock_shared(hashtextextended('session-tenancy:' || ${workspace.workspaceId}, 0))`;
      await tx`set local session_replication_role = replica`;
      await tx`
        update sessions set created_by_kind = 'service', created_by_subject_id = 'scheduler',
          created_by_context = jsonb_build_object('scheduledTaskId', ${taskId}::text),
          scheduled_task_id = ${taskId}
        where id = ${id}`;
      await tx`update session_event_cursors set scheduled_task_id = ${taskId} where session_id = ${id}`;
    });
  return id;
}

/** Many chats at once; `automations` x `runs` when given, else ordinary chats. */
async function bulk(
  workspace: Workspace,
  channelId: string,
  input: { chats: number } | { automations: number; runs: number },
) {
  const runs = "runs" in input;
  await withWorkspaceSessionActivityRls(db, workspace.workspaceId, async (tx) => {
    await tx.execute(sql`
      insert into sessions(id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy, root_session_id, status,
        metadata, created_by_kind, created_by_subject_id, created_by_context, channel_id)
      select row.id, ${workspace.accountId}, ${workspace.workspaceId}, 'Bulk', 'test-model',
        'medium', 'standard', 'none', row.id,
        jsonb_build_object('mode','explicit','inheritedFromSessionId',null), row.id, 'idle',
        row.context, 'service', ${runs ? "scheduler" : "importer"}, row.context,
        ${channelId}::uuid
      from (
        select gen_random_uuid() id, case when ${runs}
          then jsonb_build_object('scheduledTaskId', 'bulk-' || outer_n) else '{}'::jsonb end context
        from generate_series(1, ${runs ? input.automations : 1}) outer_n
        cross join generate_series(1, ${runs ? input.runs : input.chats}) inner_n
      ) row`);
  });
}

/** What the caller reads today: one list request per project. */
async function lists(
  workspace: Workspace,
  authority: Authority,
  channelIds: string[],
  limit: number,
) {
  const projects = [];
  for (const channelId of channelIds) {
    const page = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...authority,
      channelId,
      parentSessionId: null,
      scheduledRuns: "group",
      includePinned: false,
      limit,
    });
    projects.push({ channelId, sessions: page.sessions, nextCursor: page.nextCursor });
  }
  return projects;
}

const place = (cursor: string | null) => {
  if (!cursor) return null;
  const decoded = decodeSessionListCursor(cursor);
  // The snapshot is when the list was read; it is not part of a row's place.
  if (decoded && "snapshotRevision" in decoded) return { ...decoded, snapshotRevision: null };
  return decoded;
};

/** The previews are, field by field, the first rows of each project's own list. */
async function expectParity(
  workspace: Workspace,
  authority: Authority,
  channelIds: string[],
  limit: number,
) {
  const expected = await lists(workspace, authority, channelIds, limit);
  const previews = await listSessionProjectPreviewsForSubject(db, workspace.workspaceId, {
    ...authority,
    channelIds,
    limit,
  });
  expect(previews.available).toBe(true);
  expect(previews.projects.map(({ nextCursor: _, ...rest }) => rest)).toEqual(
    expected.map(({ nextCursor: _, ...rest }) => rest),
  );
  expect(previews.projects.map((row) => place(row.nextCursor))).toEqual(
    expected.map((row) => place(row.nextCursor)),
  );
  return previews.projects.map((row) => row.sessions.map((session) => session.id));
}

describe("newest chats of several projects in one read (real PostgreSQL + FORCE RLS)", () => {
  test("equals each project's own list for every kind of caller", async () => {
    if (!shared) return;
    const { workspace, owner } = await ownerWorkspace();
    const viewer = `user:previews-viewer-${crypto.randomUUID()}`;
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId: viewer,
      permissions: ["sessions:read"],
    });
    const mixed = await project(workspace, "Mixed");
    const runsOnly = await project(workspace, "Runs");
    const empty = await project(workspace, "Empty");
    const other = await ownerWorkspace();
    const foreign = await project(other.workspace, "Elsewhere");
    await chat(other.workspace, foreign);

    const oldest = await chat(workspace, mixed);
    const task = crypto.randomUUID();
    const run1 = await chat(workspace, mixed, { taskId: task });
    const pinned = await chat(workspace, mixed);
    const archived = await chat(workspace, mixed);
    const run2 = await chat(workspace, mixed, { taskId: task });
    const child = await chat(workspace, mixed, { parentSessionId: oldest });
    const onlyMe = await chat(workspace, mixed, { onlyMe: owner });
    const newest = await chat(workspace, mixed);
    await chat(workspace, null);
    // The same automation counts separately in each project.
    const elsewhereRun = await chat(workspace, runsOnly, { taskId: task });
    const otherRun = await chat(workspace, runsOnly, { taskId: crypto.randomUUID() });
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: owner,
      sessionId: pinned,
      pinned: true,
    });
    await requestSessionArchive(db, {
      ...workspace,
      sessionId: archived,
      subjectId: owner,
    });

    const all = [mixed, runsOnly, empty, foreign, crypto.randomUUID()];
    for (const limit of [1, 2, 4, 5]) {
      await expectParity(workspace, { subjectId: owner }, all, limit);
      await expectParity(workspace, { subjectId: viewer }, all, limit);
    }
    expect(await expectParity(workspace, { subjectId: owner }, all, 5)).toEqual([
      [newest, onlyMe, run2, oldest],
      [otherRun, elsewhereRun],
      [],
      [],
      [],
    ]);
    // Someone else's Only me chat stays hidden; their pin doesn't hide a chat.
    expect((await expectParity(workspace, { subjectId: viewer }, all, 5))[0]).toEqual([
      newest,
      run2,
      pinned,
      oldest,
    ]);

    const scope = (input: { sessionIds: string[]; rootSessionIds?: string[] }): Authority => ({
      subjectId: viewer,
      authorizationScope: { kind: "scoped", rootSessionIds: [], ...input },
    });
    const named = await expectParity(
      workspace,
      scope({ sessionIds: [run1, onlyMe, child], rootSessionIds: [oldest] }),
      all,
      5,
    );
    // Its count covers only the runs this caller may see.
    expect(named[0]).toEqual([run1, oldest]);
    // A host may send upper-case ids, even one chat in both cases.
    const upper = await expectParity(
      workspace,
      scope({ sessionIds: [run1], rootSessionIds: [run1.toUpperCase(), oldest.toUpperCase()] }),
      all,
      5,
    );
    expect(upper[0]).toEqual([run1, oldest]);
    expect(await expectParity(workspace, scope({ sessionIds: [] }), all, 5)).toEqual([
      [],
      [],
      [],
      [],
      [],
    ]);

    // A chat follows its project at once.
    await setSessionChannel(db, {
      workspaceId: workspace.workspaceId,
      sessionId: newest,
      channelId: empty,
    });
    const moved = await expectParity(workspace, { subjectId: owner }, all, 5);
    expect(moved[0]).not.toContain(newest);
    expect(moved[2]).toEqual([newest]);
  }, 180_000);

  test("orders tied chats and folds an automation's shared and Only me runs like the list", async () => {
    if (!shared) return;
    const { workspace, owner } = await ownerWorkspace();
    const viewer = `user:previews-viewer-${crypto.randomUUID()}`;
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId: viewer,
      permissions: ["sessions:read"],
    });
    const tied = await project(workspace, "Tied");
    await bulk(workspace, tied, { chats: 12 });
    const folded = await project(workspace, "Folded");
    const [first, second] = [crypto.randomUUID(), crypto.randomUUID()];
    const firstShared = await chat(workspace, folded, { taskId: first });
    const firstOnlyMe = await chat(workspace, folded, { taskId: first, onlyMe: owner });
    await chat(workspace, folded, { taskId: second, onlyMe: owner });
    const secondShared = await chat(workspace, folded, { taskId: second });
    for (const limit of [1, 2, 5]) {
      await expectParity(workspace, { subjectId: owner }, [tied, folded], limit);
      await expectParity(workspace, { subjectId: viewer }, [tied, folded], limit);
    }
    expect((await expectParity(workspace, { subjectId: owner }, [folded], 5))[0]).toEqual([
      secondShared,
      firstOnlyMe,
    ]);
    expect((await expectParity(workspace, { subjectId: viewer }, [folded], 5))[0]).toEqual([
      secondShared,
      firstShared,
    ]);
  }, 180_000);

  test("keeps an automation whose newest run moves away while it is read", async () => {
    if (!shared) return;
    const { workspace, owner } = await ownerWorkspace();
    const channelId = await project(workspace, "Read");
    const elsewhere = await project(workspace, "Elsewhere");
    const taskId = crypto.randomUUID();
    const oldest = await chat(workspace, channelId);
    const earlierRun = await chat(workspace, channelId, { taskId });
    const newestRun = await chat(workspace, channelId, { taskId });
    const newest = await chat(workspace, channelId);
    // The ids are read in the first transaction and the chats in the second.
    let transactions = 0;
    const moving = new Proxy(db, {
      get(target, property) {
        const value = Reflect.get(target, property, target);
        if (property !== "transaction") return value;
        return async (...input: Parameters<Database["transaction"]>) => {
          transactions += 1;
          if (transactions === 2)
            await setSessionChannel(db, {
              workspaceId: workspace.workspaceId,
              sessionId: newestRun,
              channelId: elsewhere,
            });
          return await target.transaction(...input);
        };
      },
    });
    const { projects } = await listSessionProjectPreviewsForSubject(moving, workspace.workspaceId, {
      subjectId: owner,
      channelIds: [channelId],
      limit: 2,
    });
    expect(transactions).toBeGreaterThan(2);
    expect(projects[0]!.sessions.map((session) => session.id)).toEqual([newest, earlierRun]);
    expect(place(projects[0]!.nextCursor)).toMatchObject({ id: earlierRun });
    expect(oldest).not.toBe(earlierRun);
  }, 180_000);

  test("a project's cursor continues its own list without gaps or repeats", async () => {
    if (!shared) return;
    const { workspace, owner } = await ownerWorkspace();
    const channelId = await project(workspace, "Paged");
    const expected: string[] = [];
    for (let index = 0; index < 4; index += 1) {
      expected.unshift(await chat(workspace, channelId));
      expected.unshift(await chat(workspace, channelId, { taskId: `task-${index}` }));
    }
    const { projects } = await listSessionProjectPreviewsForSubject(db, workspace.workspaceId, {
      subjectId: owner,
      channelIds: [channelId],
      limit: 3,
    });
    const seen = projects[0]!.sessions.map((session) => session.id);
    let cursor = projects[0]!.nextCursor;
    while (cursor) {
      const page = await listSessionEntriesForSubject(db, workspace.workspaceId, {
        subjectId: owner,
        channelId,
        parentSessionId: null,
        scheduledRuns: "group",
        includePinned: false,
        limit: 3,
        cursor: decodeSessionListCursor(cursor)!,
      });
      seen.push(...page.sessions.map((session) => session.id));
      cursor = page.nextCursor;
    }
    expect(seen).toEqual(expected);
  }, 180_000);

  test("reads a few rows per project however many chats it holds", async () => {
    if (!shared) return;
    const { workspace, owner } = await ownerWorkspace();
    const large = await project(workspace, "Large");
    const busy = await project(workspace, "Automations");
    const quiet = await project(workspace, "Quiet");
    await chat(workspace, quiet);
    await bulk(workspace, large, { chats: 4_000 });
    const runs = SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT + 20;
    await bulk(workspace, busy, { automations: 5, runs });
    await shared.admin`analyze sessions`;
    await shared.admin`analyze session_event_cursors`;
    await expectParity(workspace, { subjectId: owner }, [large, busy, quiet], 4);
    const busyRow = (
      await listSessionProjectPreviewsForSubject(db, workspace.workspaceId, {
        subjectId: owner,
        channelIds: [busy],
        limit: 1,
      })
    ).projects[0]!.sessions[0]!;
    expect(busyRow.scheduledRuns).toEqual({
      count: SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT,
      truncated: true,
    });

    captured = [];
    await listSessionProjectPreviewsForSubject(db, workspace.workspaceId, {
      subjectId: owner,
      channelIds: [large, busy, quiet],
      limit: 4,
    });
    const statement = captured.find((item) => item.query.includes("preview_task(channel_id"));
    if (!statement) throw new Error("Preview query was not captured");
    const read = await reads(workspace, owner, statement);
    expect(read.indexes).toContain("session_event_cursors_project_list_idx");
    expect(read.rows).toBeLessThan(100);

    // A caller limited to named chats costs what it may see, not the workspace.
    const allowed = (
      await shared.admin<{ id: string }[]>`
        select id from sessions where channel_id = ${large} order by id limit 100`
    ).map((row) => row.id);
    const scoped: Authority = {
      subjectId: owner,
      authorizationScope: {
        kind: "scoped",
        rootSessionIds: allowed.slice(0, 50),
        sessionIds: allowed.slice(50),
      },
    };
    await expectParity(workspace, scoped, [large, busy, quiet], 5);
    captured = [];
    await listSessionProjectPreviewsForSubject(db, workspace.workspaceId, {
      ...scoped,
      channelIds: [large, busy, quiet],
      limit: 5,
    });
    const statements = captured;
    expect(statements.some((item) => item.query.includes("visible as materialized"))).toBe(true);
    for (const item of statements) {
      // The ids travel as one array: a list in a filter is read again for every chat.
      expect(item.parameters.length).toBeLessThan(allowed.length);
      const { rows, indexes } = await reads(workspace, owner, item);
      expect(indexes).not.toContain("sessions_workspace_updated_id_idx");
      expect(rows).toBeLessThan(500);
    }
  }, 180_000);

  test("bounds projects per read and chats per project", async () => {
    if (!shared) return;
    const { workspace, owner } = await ownerWorkspace();
    const read = async (channelIds: string[], limit: number) =>
      await listSessionProjectPreviewsForSubject(db, workspace.workspaceId, {
        subjectId: owner,
        channelIds,
        limit,
      });
    const ids = Array.from({ length: 41 }, () => crypto.randomUUID());
    await expect(read(ids, 4)).rejects.toThrow("at most 40 projects");
    for (const limit of [0, 6, 1.5]) await expect(read(ids.slice(0, 1), limit)).rejects.toThrow();
    expect((await read(ids.slice(0, 40), 5)).projects).toHaveLength(40);
    expect(await read([], 5)).toEqual({ available: true, projects: [] });
  }, 60_000);
});
