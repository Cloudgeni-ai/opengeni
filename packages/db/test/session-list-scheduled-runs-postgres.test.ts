import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  createDb,
  createSession,
  ensureManagedAccessForUser,
  grantWorkspaceAccess,
  listSessionEntriesForSubject,
  listSessionsForSubject,
  requestSessionArchive,
  SessionListCursorError,
  SessionListCursorExpiredError,
  SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT,
  setSessionPin,
  withSessionRlsActorContext,
  type Database,
  type DbClient,
  decodeSessionListCursor,
  type ListSessionsForSubjectOptions,
} from "../src/index";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

type Workspace = { accountId: string; workspaceId: string };

async function ownerWorkspace(): Promise<{ workspace: Workspace; owner: string }> {
  const userId = crypto.randomUUID();
  const access = await ensureManagedAccessForUser(db, {
    userId,
    email: `${userId}@example.test`,
    name: "Automation run folding owner",
  });
  const grant = access.workspaceGrants.find(
    (item) => item.workspaceId === access.defaultWorkspaceId,
  )!;
  return {
    workspace: { accountId: grant.accountId, workspaceId: grant.workspaceId },
    owner: grant.subjectId,
  };
}

/**
 * Sessions are created one transaction at a time, so creation order is
 * activity order. A run is a chat the scheduler started for its automation;
 * `forgedTaskId` is an ordinary chat whose metadata merely names one.
 */
async function session(
  workspace: Workspace,
  message: string,
  options: { taskId?: string; privateOwner?: string; forgedTaskId?: string } = {},
) {
  const namedTask = options.taskId ?? options.forgedTaskId;
  const create = () =>
    createSession(db, {
      ...workspace,
      initialMessage: message,
      resources: [],
      metadata: namedTask ? { scheduledTaskId: namedTask } : {},
      model: "test-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      ...(options.privateOwner
        ? { visibility: "user_private" as const, subjectId: options.privateOwner }
        : {}),
      ...(options.privateOwner
        ? { createdBy: { kind: "subject" as const, subjectId: options.privateOwner } }
        : options.taskId
          ? {
              createdBy: { kind: "service" as const, subjectId: "scheduler", label: "Scheduler" },
              createdByContext: { scheduledTaskId: options.taskId },
            }
          : options.forgedTaskId
            ? {
                createdBy: { kind: "subject" as const, subjectId: "user:forger" },
                createdByContext: { scheduledTaskId: options.forgedTaskId },
              }
            : {}),
    });
  const created = options.privateOwner
    ? await withSessionRlsActorContext({ subjectId: options.privateOwner }, create)
    : await create();
  // Only a person can create a private chat; give this one the scheduler's
  // provenance directly, so a run the viewer can't see exists.
  const privateTaskId = options.privateOwner ? options.taskId : undefined;
  if (privateTaskId)
    await admin.begin(async (tx) => {
      await tx`
        select set_config('opengeni.account_id', ${workspace.accountId}, true),
          set_config('opengeni.workspace_id', ${workspace.workspaceId}, true),
          pg_advisory_xact_lock_shared(hashtextextended('session-tenancy:' || ${workspace.workspaceId}, 0))`;
      await tx`set local session_replication_role = replica`;
      await tx`
        update sessions set created_by_kind = 'service', created_by_subject_id = 'scheduler',
          created_by_context = jsonb_build_object('scheduledTaskId', ${privateTaskId}::text),
          scheduled_task_id = ${privateTaskId}
        where id = ${created.id}`;
      // Triggers are off: copy the automation to the event cursor as 1924's does.
      await tx`
        update session_event_cursors set scheduled_task_id = ${privateTaskId}
        where session_id = ${created.id}`;
    });
  const [stored] = await admin<{ task: string | null; cursorTask: string | null }[]>`
    select s.scheduled_task_id as task, c.scheduled_task_id as "cursorTask"
    from sessions s join session_event_cursors c on c.session_id = s.id
    where s.id = ${created.id}`;
  expect(stored?.task ?? null).toBe(options.taskId ?? null);
  expect(stored?.cursorTask ?? null).toBe(options.taskId ?? null);
  return created;
}

/**
 * Moves a session's activity forward, as a new turn's events would: only the
 * event cursor row changes, never the sessions row, so a fold that ordered by
 * the sessions row's own activity columns would get these pages wrong.
 */
async function touch(workspace: Workspace, sessionId: string) {
  await admin.begin(async (tx) => {
    await tx`
      select set_config('opengeni.account_id', ${workspace.accountId}, true),
        set_config('opengeni.workspace_id', ${workspace.workspaceId}, true),
        pg_advisory_xact_lock_shared(hashtextextended('session-tenancy:' || ${workspace.workspaceId}, 0))`;
    await tx`
      update session_event_cursors
      set activity_at = clock_timestamp(), activity_xid = pg_current_xact_id()
      where session_id = ${sessionId}`;
  });
}

/** Names chats directly, leaving their activity alone. */
async function name(workspace: Workspace, titles: ReadonlyArray<readonly [string, string]>) {
  await admin.begin(async (tx) => {
    await tx`
      select set_config('opengeni.account_id', ${workspace.accountId}, true),
        set_config('opengeni.workspace_id', ${workspace.workspaceId}, true),
        pg_advisory_xact_lock_shared(hashtextextended('session-tenancy:' || ${workspace.workspaceId}, 0))`;
    await tx`set local session_replication_role = replica`;
    for (const [id, title] of titles)
      await tx`update sessions set title = ${title}, title_source = 'user' where id = ${id}`;
  });
}

type Row = {
  id: string;
  scheduledRuns?: { count: number; truncated?: true | undefined } | undefined;
};

/** Every row of a list, page by page, as `[id, run count]` pages. */
async function pages(
  workspace: Workspace,
  options: ListSessionsForSubjectOptions,
): Promise<Array<Array<[string, number | null]>>> {
  const result: Array<Array<[string, number | null]>> = [];
  let cursor: string | null | undefined;
  for (let read = 0; read < 20; read += 1) {
    const page = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      ...(cursor ? { cursor: decodeSessionListCursor(cursor)! } : {}),
    });
    result.push(
      page.sessions.map((row: Row) => [row.id, row.scheduledRuns?.count ?? null] as const),
    );
    cursor = page.nextCursor;
    if (!cursor) return result;
  }
  throw new Error("pagination did not end");
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-list-scheduled-runs");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error(
        "[session-list-scheduled-runs] OPENGENI_REQUIRE_REAL_DB=1 but the real PostgreSQL harness is unavailable",
      );
    }
    available = false;
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

describe("session list folds automation runs into rows (real PostgreSQL + FORCE RLS)", () => {
  test("pages by rows, counts only visible runs, and leaves unfolded lists unchanged", async () => {
    if (!available) return;
    const { workspace, owner } = await ownerWorkspace();
    const viewer = `user:runs-viewer-${crypto.randomUUID()}`;
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId: viewer,
      permissions: ["sessions:read"],
    });
    const taskA = crypto.randomUUID();
    const taskB = crypto.randomUUID();

    const chat1 = await session(workspace, "planning one");
    const chat2 = await session(workspace, "planning two");
    const runsA: string[] = [];
    const runsB: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      runsA.push((await session(workspace, `run a${index}`, { taskId: taskA })).id);
      runsB.push((await session(workspace, `run b${index}`, { taskId: taskB })).id);
    }
    const chat3 = await session(workspace, "planning three");
    // The newest run of A is private to the owner: the viewer can't see it.
    const privateA = await session(workspace, "private run of a", {
      taskId: taskA,
      privateOwner: owner,
    });

    const root = {
      parentSessionId: null,
      includePinned: false,
      materializeSnapshot: true,
      limit: 2,
    } satisfies Partial<ListSessionsForSubjectOptions>;
    const a = (index: number) => runsA[index]!;
    const b = (index: number) => runsB[index]!;

    // Old clients: every run is its own row, with no fold fields or receipt.
    const unfolded = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...root,
      subjectId: viewer,
      limit: 50,
    });
    expect(unfolded.scheduledRuns).toBeUndefined();
    expect(unfolded.sessions.map((row) => row.id)).toEqual([
      chat3.id,
      b(4),
      a(4),
      b(3),
      a(3),
      b(2),
      a(2),
      b(1),
      a(1),
      b(0),
      a(0),
      chat2.id,
      chat1.id,
    ]);
    expect(unfolded.sessions.every((row) => !("scheduledRuns" in row))).toBe(true);

    // Folded: one row per automation, every page adds new rows, and a run
    // the viewer can't see neither hides nor counts.
    const folded = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...root,
      subjectId: viewer,
      scheduledRuns: "group",
    });
    expect(folded.scheduledRuns).toBe("group");
    expect(await pages(workspace, { ...root, subjectId: viewer, scheduledRuns: "group" })).toEqual([
      [
        [chat3.id, null],
        [b(4), 5],
      ],
      [
        [a(4), 5],
        [chat2.id, null],
      ],
      [[chat1.id, null]],
    ]);
    expect(await pages(workspace, { ...root, subjectId: owner, scheduledRuns: "group" })).toEqual([
      [
        [privateA.id, 6],
        [chat3.id, null],
      ],
      [
        [b(4), 5],
        [chat2.id, null],
      ],
      [[chat1.id, null]],
    ]);

    // The full projection folds the same way.
    const full = await listSessionsForSubject(db, workspace.workspaceId, {
      ...root,
      subjectId: viewer,
      limit: 50,
      scheduledRuns: "group",
    });
    expect(full.scheduledRuns).toBe("group");
    expect(full.sessions.map((row) => [row.id, row.scheduledRuns?.count ?? null])).toEqual([
      [chat3.id, null],
      [b(4), 5],
      [a(4), 5],
      [chat2.id, null],
      [chat1.id, null],
    ]);

    // Creation order folds the same way.
    expect(
      await pages(workspace, {
        ...root,
        subjectId: viewer,
        limit: 50,
        sortBy: "createdAt",
        scheduledRuns: "group",
      }),
    ).toEqual([
      [
        [chat3.id, null],
        [b(4), 5],
        [a(4), 5],
        [chat2.id, null],
        [chat1.id, null],
      ],
    ]);
    // Name order keeps one row per automation, still counting every run.
    const byName = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...root,
      subjectId: viewer,
      limit: 50,
      sortBy: "name",
      scheduledRuns: "group",
    });
    const byNameTasks = byName.sessions.map((row) => row.scheduledTaskId);
    expect(byNameTasks.filter((task) => task === taskA)).toHaveLength(1);
    expect(byNameTasks.filter((task) => task === taskB)).toHaveLength(1);
    expect(byName.sessions).toHaveLength(5);
    expect(
      byName.sessions.filter((row) => row.scheduledTaskId).map((row) => row.scheduledRuns?.count),
    ).toEqual([5, 5]);

    // A host scope narrows the runs a row stands for, too.
    expect(
      await pages(workspace, {
        ...root,
        subjectId: viewer,
        limit: 50,
        authorizationScope: {
          kind: "scoped",
          rootSessionIds: [a(0), a(1), chat1.id],
          sessionIds: [],
        },
        scheduledRuns: "group",
      }),
    ).toEqual([
      [
        [a(1), 2],
        [chat1.id, null],
      ],
    ]);

    // The rows of one automation, unfolded, through its filter.
    const taskRuns = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...root,
      subjectId: viewer,
      limit: 50,
      scheduledTaskId: taskA,
    });
    expect(taskRuns.sessions.map((row) => row.id)).toEqual([a(4), a(3), a(2), a(1), a(0)]);
  });

  test("cursors stay stable while runs arrive, and pins and archive leave the fold", async () => {
    if (!available) return;
    const { workspace, owner } = await ownerWorkspace();
    const task = crypto.randomUUID();
    const chat1 = await session(workspace, "older chat");
    const runs: string[] = [];
    for (let index = 0; index < 4; index += 1)
      runs.push((await session(workspace, `run ${index}`, { taskId: task })).id);
    const chat2 = await session(workspace, "newer chat");
    const options = {
      subjectId: owner,
      parentSessionId: null,
      includePinned: true,
      materializeSnapshot: true,
      limit: 1,
      scheduledRuns: "group",
    } satisfies ListSessionsForSubjectOptions;

    const first = await listSessionEntriesForSubject(db, workspace.workspaceId, options);
    expect(first.sessions.map((row) => row.id)).toEqual([chat2.id]);
    // A new run arrives above the cursor: the next page still holds the next
    // row, and older runs stay folded behind it.
    const newest = await session(workspace, "run 4", { taskId: task });
    const second = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      cursor: decodeSessionListCursor(first.nextCursor!)!,
    });
    expect(second.sessions.map((row) => row.id)).toEqual([chat1.id]);
    expect(second.nextCursor).toBeNull();
    // Refreshing page one shows the new run as the automation's row.
    const refreshed = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      limit: 50,
    });
    expect(refreshed.sessions.map((row) => [row.id, row.scheduledRuns?.count ?? null])).toEqual([
      [newest.id, 5],
      [chat2.id, null],
      [chat1.id, null],
    ]);

    // A pinned run is a pin, not part of its automation's row.
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: owner,
      sessionId: newest.id,
      pinned: true,
    });
    // An archived run leaves the active list and its count.
    await requestSessionArchive(db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      sessionId: runs[3]!,
      subjectId: owner,
    });
    const afterPinAndArchive = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      limit: 50,
    });
    expect(afterPinAndArchive.pinned.map((row) => [row.id, row.scheduledRuns ?? null])).toEqual([
      [newest.id, null],
    ]);
    expect(
      afterPinAndArchive.sessions.map((row) => [row.id, row.scheduledRuns?.count ?? null]),
    ).toEqual([
      [chat2.id, null],
      [runs[2]!, 3],
      [chat1.id, null],
    ]);

    // Folded and unfolded pages share one order, so a cursor carries over
    // either way (as between API versions during a rollout).
    const unfolded = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      scheduledRuns: undefined,
    });
    expect(unfolded.sessions.map((row) => row.id)).toEqual([chat2.id]);
    const foldedAfterUnfolded = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      cursor: decodeSessionListCursor(unfolded.nextCursor!)!,
    });
    expect(
      foldedAfterUnfolded.sessions.map((row) => [row.id, row.scheduledRuns?.count ?? null]),
    ).toEqual([[runs[2]!, 3]]);
    const unfoldedAfterFolded = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      scheduledRuns: undefined,
      cursor: decodeSessionListCursor(foldedAfterUnfolded.nextCursor!)!,
    });
    expect(unfoldedAfterFolded.sessions.map((row) => row.id)).toEqual([runs[1]!]);
    // A different filter is still a different list.
    await expect(
      listSessionEntriesForSubject(db, workspace.workspaceId, {
        ...options,
        mineOnly: true,
        cursor: decodeSessionListCursor(unfolded.nextCursor!)!,
      }),
    ).rejects.toBeInstanceOf(SessionListCursorError);
    await expect(
      listSessionEntriesForSubject(db, workspace.workspaceId, {
        ...options,
        cursor: {
          kind: "snapshot",
          snapshotId: crypto.randomUUID(),
          offset: 1,
          parentSessionFilter: "root",
          search: null,
          archiveMode: "active",
        },
      }),
    ).rejects.toBeInstanceOf(SessionListCursorExpiredError);
  });

  test("each sort keeps an automation's row where its own runs put it, and only the scheduler's chats are runs", async () => {
    if (!available) return;
    const { workspace, owner } = await ownerWorkspace();
    const task = crypto.randomUUID();
    const cOld = await session(workspace, "old chat");
    const r0 = await session(workspace, "run 0", { taskId: task });
    const r1 = await session(workspace, "run 1", { taskId: task });
    const cMid = await session(workspace, "middle chat");
    const r2 = await session(workspace, "run 2", { taskId: task });
    const cNew = await session(workspace, "new chat");
    const base = {
      subjectId: owner,
      parentSessionId: null,
      includePinned: false,
      materializeSnapshot: true,
      limit: 2,
      scheduledRuns: "group",
    } satisfies ListSessionsForSubjectOptions;

    // Creation order: activity in an older run never moves the row, so the
    // automation is on exactly one page.
    const byCreation = { ...base, sortBy: "createdAt" } satisfies ListSessionsForSubjectOptions;
    const first = await listSessionEntriesForSubject(db, workspace.workspaceId, byCreation);
    expect(first.sessions.map((row) => [row.id, row.scheduledRuns?.count ?? null])).toEqual([
      [cNew.id, null],
      [r2.id, 3],
    ]);
    await touch(workspace, r0.id);
    const second = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...byCreation,
      cursor: decodeSessionListCursor(first.nextCursor!)!,
    });
    expect(second.sessions.map((row) => [row.id, row.scheduledRuns?.count ?? null])).toEqual([
      [cMid.id, null],
      [cOld.id, null],
    ]);
    // Activity order follows the run that was active last.
    expect(await pages(workspace, { ...base, limit: 50 })).toEqual([
      [
        [r0.id, 3],
        [cNew.id, null],
        [cMid.id, null],
        [cOld.id, null],
      ],
    ]);
    // Name order: one row at its first run in name order, however the runs'
    // activity changes.
    const runIds = [r0.id, r1.id, r2.id];
    const byName = await pages(workspace, { ...base, sortBy: "name", limit: 50 });
    const nameRow = byName.flat().filter(([id]) => runIds.includes(id));
    expect(nameRow.map(([, count]) => count)).toEqual([3]);
    expect(byName.flat()).toHaveLength(4);
    for (const run of runIds) await touch(workspace, run);
    expect(await pages(workspace, { ...base, sortBy: "name", limit: 50 })).toEqual(byName);

    // A chat whose metadata merely names the automation is not one of its
    // runs: it neither becomes the row nor hides or adds to it.
    const forged = await session(workspace, "forged run", { forgedTaskId: task });
    expect(await pages(workspace, { ...base, limit: 50 })).toEqual([
      [
        [forged.id, null],
        [r2.id, 3],
        [cNew.id, null],
        [cMid.id, null],
        [cOld.id, null],
      ],
    ]);
    // A folded page names the automation only on its runs, so a client that
    // groups rows by it never folds the forged chat in; an unfolded page keeps
    // the metadata value it always returned.
    const automationOf = async (options: ListSessionsForSubjectOptions) =>
      Object.fromEntries(
        (await listSessionEntriesForSubject(db, workspace.workspaceId, options)).sessions.map(
          (row) => [row.id, row.scheduledTaskId],
        ),
      );
    const folded = await automationOf({ ...base, limit: 50 });
    expect([folded[forged.id], folded[r2.id], folded[cNew.id]]).toEqual([null, task, null]);
    const unfolded = await automationOf({ ...base, scheduledRuns: undefined, limit: 50 });
    expect([unfolded[forged.id], unfolded[r2.id], unfolded[cNew.id]]).toEqual([task, task, null]);
    const runsOnly = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...base,
      scheduledRuns: undefined,
      limit: 50,
      scheduledTaskId: task,
    });
    expect(runsOnly.sessions.map((row) => row.id)).toEqual([r2.id, r1.id, r0.id]);
  });

  test("a filtered fold finds an automation's only matching run past a full page of chats", async () => {
    if (!available) return;
    const { workspace, owner } = await ownerWorkspace();
    const task = crypto.randomUUID();
    // The automation's only run matching the search is older than three
    // matching chats; its newer runs don't match.
    const old = await session(workspace, "alpha run", { taskId: task });
    const c1 = await session(workspace, "alpha chat 1");
    const c2 = await session(workspace, "alpha chat 2");
    const c3 = await session(workspace, "alpha chat 3");
    const newer = [];
    for (let index = 0; index < 3; index += 1)
      newer.push(await session(workspace, `beta run ${index}`, { taskId: task }));
    await name(workspace, [
      [old.id, "alpha run"],
      [c1.id, "alpha chat 1"],
      [c2.id, "alpha chat 2"],
      [c3.id, "alpha chat 3"],
      ...newer.map((run, index) => [run.id, `beta run ${index}`] as const),
    ]);
    for (const sortBy of ["updatedAt", "createdAt"] as const) {
      const options = {
        subjectId: owner,
        parentSessionId: null,
        includePinned: false,
        materializeSnapshot: true,
        scheduledRuns: "group",
        search: "alpha",
        sortBy,
      } satisfies ListSessionsForSubjectOptions;
      expect(await pages(workspace, { ...options, limit: 2 })).toEqual([
        [
          [c3.id, null],
          [c2.id, null],
        ],
        [
          [c1.id, null],
          [old.id, 1],
        ],
      ]);
      expect(await pages(workspace, { ...options, limit: 50 })).toEqual([
        [
          [c3.id, null],
          [c2.id, null],
          [c1.id, null],
          [old.id, 1],
        ],
      ]);
    }
    // Name order runs the other way: "alpha run" sorts after every chat.
    expect(
      await pages(workspace, {
        subjectId: owner,
        parentSessionId: null,
        includePinned: false,
        materializeSnapshot: true,
        scheduledRuns: "group",
        search: "alpha",
        sortBy: "name",
        limit: 2,
      }),
    ).toEqual([
      [
        [c1.id, null],
        [c2.id, null],
      ],
      [
        [c3.id, null],
        [old.id, 1],
      ],
    ]);
    // A second matching run: the row is the automation's first matching run
    // in each sort's own order, and counts both.
    const newest = await session(workspace, "alpha run newest", { taskId: task });
    await name(workspace, [[newest.id, "alpha run newest"]]);
    for (const sortBy of ["updatedAt", "createdAt"] as const)
      expect(
        await pages(workspace, {
          subjectId: owner,
          parentSessionId: null,
          includePinned: false,
          materializeSnapshot: true,
          scheduledRuns: "group",
          search: "alpha",
          sortBy,
          limit: 50,
        }),
      ).toEqual([
        [
          [newest.id, 2],
          [c3.id, null],
          [c2.id, null],
          [c1.id, null],
        ],
      ]);
    expect(
      await pages(workspace, {
        subjectId: owner,
        parentSessionId: null,
        includePinned: false,
        materializeSnapshot: true,
        scheduledRuns: "group",
        search: "alpha",
        sortBy: "name",
        limit: 50,
      }),
    ).toEqual([
      [
        [c1.id, null],
        [c2.id, null],
        [c3.id, null],
        [old.id, 2],
      ],
    ]);
    // An upper date bound alone keeps the walk, which skips the newer runs
    // inside the run index: the automation's only run before it still heads.
    for (const sortBy of ["updatedAt", "createdAt"] as const)
      for (const limit of [1, 50])
        expect(
          await pages(workspace, {
            subjectId: owner,
            parentSessionId: null,
            includePinned: false,
            materializeSnapshot: true,
            scheduledRuns: "group",
            createdBefore: new Date(c2.createdAt),
            sortBy,
            limit,
          }),
        ).toEqual(
          limit === 1
            ? [[[c1.id, null]], [[old.id, 1]]]
            : [
                [
                  [c1.id, null],
                  [old.id, 1],
                ],
              ],
        );
  });

  test("counts stop at the bound and say so", async () => {
    if (!available) return;
    const { workspace, owner } = await ownerWorkspace();
    const task = crypto.randomUUID();
    for (let batch = 0; batch <= SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT; batch += 25)
      await Promise.all(
        Array.from(
          { length: Math.min(25, SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT + 1 - batch) },
          (_, index) => session(workspace, `run ${batch + index}`, { taskId: task }),
        ),
      );
    const page = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId: owner,
      parentSessionId: null,
      includePinned: false,
      materializeSnapshot: true,
      limit: 10,
      scheduledRuns: "group",
    });
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0]!.scheduledRuns).toEqual({
      count: SESSION_LIST_SCHEDULED_RUN_COUNT_LIMIT,
      truncated: true,
    });
  });

  test("folded project counts count each automation's runs once; chats still counts each run", async () => {
    if (!available) return;
    const { workspace, owner } = await ownerWorkspace();
    const viewer = `user:runs-count-viewer-${crypto.randomUUID()}`;
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId: viewer,
      permissions: ["sessions:read"],
    });
    const taskA = crypto.randomUUID();
    const taskB = crypto.randomUUID();
    const taskPrivate = crypto.randomUUID();
    await session(workspace, "planning one");
    for (let index = 0; index < 3; index += 1) {
      await session(workspace, `run a${index}`, { taskId: taskA });
      await session(workspace, `run b${index}`, { taskId: taskB });
    }
    // A chat that merely names an automation is an ordinary chat.
    await session(workspace, "forged run", { forgedTaskId: taskA });
    // Only the owner sees this automation's run.
    await session(workspace, "private run", { taskId: taskPrivate, privateOwner: owner });
    const pinnedRun = await session(workspace, "pinned run of b", { taskId: taskB });
    const archivedRun = await session(workspace, "archived run of a", { taskId: taskA });
    await session(workspace, "planning two");
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: viewer,
      sessionId: pinnedRun.id,
      pinned: true,
    });
    await requestSessionArchive(db, {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      sessionId: archivedRun.id,
      subjectId: owner,
    });

    for (const subjectId of [viewer, owner])
      for (const fold of [true, false]) {
        const options = {
          subjectId,
          parentSessionId: null,
          includePinned: false,
          materializeSnapshot: true,
          channelId: null,
          ...(fold ? { scheduledRuns: "group" as const } : {}),
        } satisfies ListSessionsForSubjectOptions;
        const totals = await listSessionEntriesForSubject(db, workspace.workspaceId, {
          ...options,
          includeTotals: true,
          limit: 1,
        });
        const counted = totals.totals?.groups.find((group) => group.channelId === null);
        // The count for the page's rows is exactly the rows Default's own
        // page lists, read to its end: folded with the fold, as before without.
        const rows = (await pages(workspace, { ...options, limit: 2 })).flat();
        expect(fold ? counted?.foldedChats : counted?.chats).toBe(rows.length);
        // Only a folded read carries the folded count.
        if (!fold) expect(counted).not.toHaveProperty("foldedChats");
      }
    const folded = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId: viewer,
      parentSessionId: null,
      includePinned: false,
      materializeSnapshot: true,
      includeTotals: true,
      scheduledRuns: "group",
      limit: 1,
    });
    const defaultGroup = folded.totals?.groups.find((group) => group.channelId === null);
    // Two plain chats, the forged one, and one row each for A and B.
    expect(defaultGroup?.foldedChats).toBe(5);
    // chats keeps its meaning for existing callers: each run on its own
    // (3 of A, 3 unpinned of B) besides the three ordinary chats.
    expect(defaultGroup?.chats).toBe(9);
  });
});
