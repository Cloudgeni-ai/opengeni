import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type postgres from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  decodeSessionListCursor,
  getAnySessionInGroup,
  getInitializedSessionCreateReplay,
  getSession,
  getSessionByCreateIdempotencyKey,
  getSessionChainRoot,
  getSessionForSubject,
  getSessionLineage,
  getSessionModelGate,
  listSessionDiscoverySummaries,
  listSessionEntriesForSubject,
  listSessions,
  listSessionsForSubject,
  setSessionAttention,
  setSessionPin,
  SessionArchivedPinError,
  SessionAttentionVersionConflictError,
  SessionPinVersionConflictError,
  SessionCreateIdempotencyUnavailableError,
  type Database,
  type SessionListCursor,
  evaluateSessionControls,
  evaluateSessionDiscoveryControls,
  withWorkspaceRls,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let db: Database;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-read-concurrent-delete");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
  db = client.db;
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
});

type Scope = { accountId: string; workspaceId: string; subjectId: string };

async function workspace(): Promise<Scope> {
  const id = crypto.randomUUID();
  const grant = (
    await bootstrapWorkspace(db, {
      accountExternalSource: "test",
      accountExternalId: id,
      accountName: "Read during delete",
      workspaceExternalSource: "test",
      workspaceExternalId: id,
      workspaceName: "Read during delete",
      subjectId: `read-delete-${id}`,
    })
  ).workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
  };
}

const keyFor = (name: string) => `create-${name}`;

async function chat(scope: Scope, name: string, parentSessionId?: string) {
  return await createSession(db, createInput(scope, name, parentSessionId));
}

function createInput(scope: Scope, name: string, parentSessionId?: string) {
  return {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    initialMessage: name,
    resources: [],
    metadata: {},
    // One model per chat, so a row that takes another row's values shows.
    model: `scripted-${name}`,
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
    createIdempotencyKey: keyFor(name),
    ...(parentSessionId ? { parentSessionId } : {}),
  };
}

/**
 * Where the deletion commits:
 * - `row`: while the statement that first reads the chat is still running. It
 *   keeps its snapshot and returns the chat; every later statement misses it.
 * - `control`: after the chat and its event cursor were read, before its control:
 *   the reads on either side of it are the MCP servers and the workspace control.
 * - `cursor`: after the chat and its control were read, before its event cursor.
 *   A person's list reads them in that order.
 * - `pin`: after the chat and its event cursor were read, before its pin row.
 */
type Gap = "row" | "control" | "cursor" | "pin";

async function whileDeleting<T>(
  gap: Gap,
  scope: Scope,
  sessionIds: string[],
  read: () => Promise<T>,
): Promise<T> {
  const admin = shared.admin;
  const gate = `read-delete-${sessionIds[0]}`;
  if (gap === "row") {
    await admin.unsafe(`
      create function public.test_read_gate(session_id uuid) returns boolean
      language plpgsql volatile as $$
      begin
        if session_id = '${sessionIds[0]}'::uuid then
          perform pg_advisory_xact_lock_shared(hashtextextended('${gate}', 0));
        end if;
        return true;
      end $$;
      create policy test_read_gate on public.sessions as restrictive for select
        using (public.test_read_gate(id));`);
  }
  try {
    let outcome: Promise<{ value: T } | { error: unknown }> | undefined;
    await admin.begin(async (tx) => {
      if (gap === "row") await tx`select pg_advisory_xact_lock(hashtextextended(${gate}, 0))`;
      if (gap === "control")
        await tx`lock table session_mcp_servers, workspace_inference_controls
          in access exclusive mode`;
      if (gap === "cursor")
        await tx`lock table session_turns, session_mcp_servers in access exclusive mode`;
      if (gap === "pin") await tx`lock table session_pins in access exclusive mode`;
      const [self] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
      outcome = read().then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [waiting] = await admin<{ count: number }[]>`
          select count(*)::int as count from pg_stat_activity
          where ${self!.pid} = any(pg_blocking_pids(pid))`;
        if (waiting!.count > 0) break;
        if (Date.now() > deadline) throw new Error("the read never reached the gate");
        await Bun.sleep(10);
      }
      await tx`delete from sessions
        where workspace_id = ${scope.workspaceId} and id = any(${sessionIds}::uuid[])`;
    });
    const settled = await outcome!;
    if ("error" in settled) throw settled.error;
    return settled.value;
  } finally {
    if (gap === "row")
      await admin.unsafe(`
        drop policy test_read_gate on public.sessions;
        drop function public.test_read_gate(uuid);`);
  }
}

const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);

describe("a chat deleted while a list is read is left out", () => {
  const lists: Array<{
    name: string;
    gaps?: Gap[];
    read: (scope: Scope) => Promise<readonly { id: string }[]>;
  }> = [
    {
      name: "full list",
      gaps: ["row"],
      read: async ({ workspaceId, subjectId }) =>
        (await listSessionsForSubject(db, workspaceId, { subjectId, limit: 10 })).sessions,
    },
    {
      name: "compact list",
      gaps: ["row", "cursor"],
      read: async ({ workspaceId, subjectId }) =>
        (await listSessionEntriesForSubject(db, workspaceId, { subjectId, limit: 10 })).sessions,
    },
    {
      name: "compact list by creation",
      gaps: ["row", "cursor"],
      read: async ({ workspaceId, subjectId }) =>
        (
          await listSessionEntriesForSubject(db, workspaceId, {
            subjectId,
            limit: 10,
            sortBy: "createdAt",
          })
        ).sessions,
    },
    { name: "worker list", read: async ({ workspaceId }) => await listSessions(db, workspaceId) },
    {
      name: "agent list",
      read: async ({ workspaceId }) =>
        (await listSessionDiscoverySummaries(db, workspaceId, { limit: 10, orderBy: "createdAt" }))
          .sessions,
    },
  ];
  for (const list of lists)
    for (const gap of list.gaps ?? (["row", "control"] as const))
      test(`${list.name} (${gap})`, async () => {
        const scope = await workspace();
        const older = await chat(scope, "older");
        const doomed = await chat(scope, "doomed");
        const newer = await chat(scope, "newer");
        const before = await list.read(scope);
        expect(ids(before)).toEqual([newer.id, doomed.id, older.id]);
        const during = await whileDeleting(gap, scope, [doomed.id], () => list.read(scope));
        // The other rows are exactly what they were, not another row's values.
        expect(during).toEqual(before.filter((row) => row.id !== doomed.id));
      }, 60_000);

  for (const gap of ["row", "cursor"] as const)
    test(`a list whose only chat is deleted is empty (${gap})`, async () => {
      const scope = await workspace();
      const doomed = await chat(scope, "doomed");
      const page = await whileDeleting(gap, scope, [doomed.id], () =>
        listSessionEntriesForSubject(db, scope.workspaceId, {
          subjectId: scope.subjectId,
          limit: 10,
        }),
      );
      expect(page).toMatchObject({ pinned: [], sessions: [], nextCursor: null });
    }, 60_000);

  for (const gap of ["row", "cursor"] as const)
    for (const pinsOnly of [true, false])
      test(`pinned chat (${gap}, pinsOnly=${pinsOnly})`, async () => {
        const scope = await workspace();
        const kept = await chat(scope, "kept");
        const doomed = await chat(scope, "doomed");
        const other = await chat(scope, "other");
        for (const sessionId of [kept.id, doomed.id])
          await setSessionPin(db, { ...scope, sessionId, pinned: true });
        const read = () =>
          listSessionEntriesForSubject(db, scope.workspaceId, {
            subjectId: scope.subjectId,
            limit: 10,
            pinsOnly,
          });
        const before = await read();
        expect(ids(before.pinned)).toContain(doomed.id);
        const during = await whileDeleting(gap, scope, [doomed.id], read);
        expect(during.pinned).toEqual(before.pinned.filter((row) => row.id !== doomed.id));
        expect(during.pinnedTruncated).toBe(false);
        expect(ids(during.sessions)).toEqual(pinsOnly ? [] : [other.id]);
      }, 60_000);

  // The deleted chat is the page's last row, which the next cursor names.
  for (const sortBy of ["updatedAt", "createdAt"] as const)
    for (const gap of ["row", "cursor"] as const)
      test(`paging continues after a deleted last row (${gap}, ${sortBy})`, async () => {
        const scope = await workspace();
        const chats = [];
        for (const name of ["a", "b", "c", "d", "e"]) chats.push(await chat(scope, name));
        const [a, b, c, d, e] = ids(chats);
        const page = (cursor?: SessionListCursor) =>
          listSessionEntriesForSubject(db, scope.workspaceId, {
            subjectId: scope.subjectId,
            limit: 2,
            sortBy,
            ...(cursor ? { cursor } : {}),
          });
        const first = await whileDeleting(gap, scope, [d!], () => page());
        expect(ids(first.sessions)).toEqual([e!]);
        expect(first.nextCursor).not.toBeNull();
        const second = await page(decodeSessionListCursor(first.nextCursor!)!);
        expect(ids(second.sessions)).toEqual([c!, b!]);
        const third = await page(decodeSessionListCursor(second.nextCursor!)!);
        expect(ids(third.sessions)).toEqual([a!]);
        expect(third.nextCursor).toBeNull();
      }, 60_000);

  for (const gap of ["row", "control"] as const)
    test(`agent list paging continues after a deleted last row (${gap})`, async () => {
      const scope = await workspace();
      const chats = [];
      for (const name of ["a", "b", "c", "d"]) chats.push(await chat(scope, name));
      const [a, b, c, d] = ids(chats);
      const first = await whileDeleting(gap, scope, [c!], () =>
        listSessionDiscoverySummaries(db, scope.workspaceId, { limit: 2, orderBy: "createdAt" }),
      );
      expect(ids(first.sessions)).toEqual([d!]);
      expect(first.hasMore).toBe(true);
      const second = await listSessionDiscoverySummaries(db, scope.workspaceId, {
        limit: 2,
        orderBy: "createdAt",
        cursor: first.nextCursor!,
      });
      expect(ids(second.sessions)).toEqual([b!, a!]);
      expect(second.hasMore).toBe(false);
    }, 60_000);
});

describe("a chat deleted while it is read is not found", () => {
  const reads: Array<{
    name: string;
    gaps?: Gap[];
    read: (scope: Scope, sessionId: string, name: string) => Promise<unknown>;
  }> = [
    { name: "getSession", read: (scope, id) => getSession(db, scope.workspaceId, id) },
    {
      name: "getSessionModelGate",
      read: (scope, id) => getSessionModelGate(db, scope.workspaceId, id),
    },
    {
      name: "getSessionForSubject",
      read: (scope, id) => getSessionForSubject(db, scope.workspaceId, id, scope.subjectId),
    },
    {
      name: "getAnySessionInGroup",
      read: (scope, id) => getAnySessionInGroup(db, scope.workspaceId, id),
    },
    {
      name: "getSessionByCreateIdempotencyKey",
      read: (scope, _id, name) =>
        getSessionByCreateIdempotencyKey(db, scope.workspaceId, keyFor(name)),
    },
    {
      // The replay holds workspace control before it reads the chat.
      name: "getInitializedSessionCreateReplay",
      gaps: ["row"],
      read: (scope, _id, name) =>
        getInitializedSessionCreateReplay(db, {
          ...scope,
          createIdempotencyKey: keyFor(name),
          selectedInstalledSkillIds: [],
        }),
    },
    {
      name: "setSessionPin",
      // Its own new row then holds the chat, so a deletion has to wait.
      gaps: ["row", "pin"],
      read: (scope, sessionId) => setSessionPin(db, { ...scope, sessionId, pinned: true }),
    },
    {
      name: "setSessionPin without a change",
      read: (scope, sessionId) => setSessionPin(db, { ...scope, sessionId, pinned: false }),
    },
    {
      name: "setSessionAttention",
      // Its own new row then holds the chat, so a deletion has to wait.
      gaps: ["row", "pin"],
      read: (scope, sessionId) => setSessionAttention(db, { ...scope, sessionId, unread: true }),
    },
    {
      name: "setSessionAttention without a change",
      read: (scope, sessionId) =>
        setSessionAttention(db, { ...scope, sessionId, activelyWorking: false }),
    },
  ];
  for (const single of reads)
    for (const gap of single.gaps ?? (["row", "control"] as const))
      test(`${single.name} (${gap})`, async () => {
        const scope = await workspace();
        const name = crypto.randomUUID();
        const doomed = await chat(scope, name);
        expect(
          await whileDeleting(gap, scope, [doomed.id], () => single.read(scope, doomed.id, name)),
        ).toBeNull();
      }, 60_000);

  // The member's row goes with the chat, so its version reads as zero.
  const refusals = [
    {
      name: "a pin version",
      error: SessionPinVersionConflictError,
      write: (scope: Scope, sessionId: string, expectedVersion: number) =>
        setSessionPin(db, { ...scope, sessionId, pinned: true, expectedVersion }),
      prepare: async (scope: Scope, sessionId: string) => {
        await setSessionPin(db, { ...scope, sessionId, pinned: true });
        return (await setSessionPin(db, { ...scope, sessionId, pinned: false }))!.pinVersion!;
      },
    },
    {
      name: "an attention version",
      error: SessionAttentionVersionConflictError,
      write: (scope: Scope, sessionId: string, expectedVersion: number) =>
        setSessionAttention(db, { ...scope, sessionId, unread: true, expectedVersion }),
      prepare: async (scope: Scope, sessionId: string) =>
        (await setSessionAttention(db, { ...scope, sessionId, activelyWorking: true }))!
          .attentionVersion!,
    },
    {
      name: "an archived chat",
      error: SessionArchivedPinError,
      write: (scope: Scope, sessionId: string) =>
        setSessionPin(db, { ...scope, sessionId, pinned: true }),
      prepare: async (_scope: Scope, sessionId: string) => {
        await shared.admin`update sessions set archived_at = now() where id = ${sessionId}`;
        return 0;
      },
    },
  ];
  for (const { name, error, write, prepare } of refusals)
    test(`${name} is refused only while the chat exists`, async () => {
      const scope = await workspace();
      const doomed = await chat(scope, "doomed");
      const version = await prepare(scope, doomed.id);
      await expect(write(scope, doomed.id, version + 1)).rejects.toBeInstanceOf(error);
      expect(
        await whileDeleting("pin", scope, [doomed.id], () => write(scope, doomed.id, version)),
      ).toBeNull();
    }, 60_000);

  test("a write PostgreSQL refuses for a chat that exists still fails", async () => {
    const scope = await workspace();
    const existing = await chat(scope, "existing");
    await shared.admin`create policy test_refuse_pins on public.session_pins
      as restrictive for insert with check (false)`;
    try {
      for (const write of [
        () => setSessionPin(db, { ...scope, sessionId: existing.id, pinned: true }),
        () => setSessionAttention(db, { ...scope, sessionId: existing.id, unread: true }),
      ])
        await expect(write()).rejects.toMatchObject({ cause: { code: "42501" } });
    } finally {
      await shared.admin`drop policy test_refuse_pins on public.session_pins`;
    }
  }, 60_000);

  test("a group read finds another member when the one it read is deleted", async () => {
    const scope = await workspace();
    const first = await chat(scope, "first");
    const second = await createSession(db, {
      ...createInput(scope, "second"),
      sandboxGroupId: first.id,
    });
    const found = await getAnySessionInGroup(db, scope.workspaceId, first.id);
    const [doomed, kept] = found!.id === first.id ? [first, second] : [second, first];
    const during = await whileDeleting("row", scope, [doomed.id], () =>
      getAnySessionInGroup(db, scope.workspaceId, first.id),
    );
    expect(during?.id).toBe(kept.id);
  }, 60_000);

  for (const gap of ["row", "control"] as const)
    test(`getSessionLineage of a deleted tree (${gap})`, async () => {
      const scope = await workspace();
      const root = await chat(scope, "root");
      const child = await chat(scope, "child", root.id);
      const grandchild = await chat(scope, "grandchild", child.id);
      expect(
        await whileDeleting(gap, scope, [child.id, root.id, grandchild.id], () =>
          getSessionLineage(db, scope.workspaceId, child.id),
        ),
      ).toBeNull();
    }, 60_000);

  test("getSessionChainRoot of a tree deleted during the walk", async () => {
    const scope = await workspace();
    const root = await chat(scope, "root");
    const child = await chat(scope, "child", root.id);
    expect(
      await whileDeleting("row", scope, [child.id, root.id], () =>
        getSessionChainRoot(db, scope.workspaceId, child.id),
      ),
    ).toBeNull();
  }, 60_000);

  test("a keyed create retry whose chat is deleted ends like a later retry", async () => {
    const scope = await workspace();
    const doomed = await chat(scope, "retried");
    const outcome = (retry: Promise<unknown>) =>
      retry.then(
        () => null,
        (error: unknown) => error,
      );
    const during = await outcome(
      whileDeleting("row", scope, [doomed.id], () => chat(scope, "retried")),
    );
    // The key stays retired after its chat is deleted.
    expect(during).toBeInstanceOf(SessionCreateIdempotencyUnavailableError);
    expect(await outcome(chat(scope, "retried"))).toEqual(during);
  }, 60_000);
});

describe("a chat that still exists but is damaged fails the read", () => {
  const reads: Array<
    [string, (scope: Scope, sessionId: string, parentId: string) => Promise<unknown>]
  > = [
    [
      "full list, pinned",
      ({ workspaceId, subjectId }) =>
        listSessionsForSubject(db, workspaceId, { subjectId, limit: 10 }),
    ],
    [
      "compact list, pinned",
      ({ workspaceId, subjectId }) =>
        listSessionEntriesForSubject(db, workspaceId, {
          subjectId,
          limit: 10,
          sortBy: "createdAt",
        }),
    ],
    ["worker list", ({ workspaceId }) => listSessions(db, workspaceId)],
    ["getSession", ({ workspaceId }, id) => getSession(db, workspaceId, id)],
    [
      "getSessionForSubject",
      ({ workspaceId, subjectId }, id) => getSessionForSubject(db, workspaceId, id, subjectId),
    ],
    [
      "getSessionLineage",
      ({ workspaceId }, _id, parentId) => getSessionLineage(db, workspaceId, parentId),
    ],
    ["getAnySessionInGroup", ({ workspaceId }, id) => getAnySessionInGroup(db, workspaceId, id)],
  ];
  for (const damage of ["no cursor", "another account's cursor"] as const)
    for (const [name, read] of reads)
      test(`${name} (${damage})`, async () => {
        const scope = await workspace();
        const other = await workspace();
        const parent = await chat(scope, "parent");
        const damaged = await chat(scope, "damaged", parent.id);
        // A person's list selects its other chats through their cursor.
        await setSessionPin(db, { ...scope, sessionId: damaged.id, pinned: true });
        if (damage === "no cursor")
          await shared.admin`delete from session_event_cursors where session_id = ${damaged.id}`;
        else
          await shared.admin.begin(async (tx) => {
            await tx`set local session_replication_role = replica`;
            await tx`update session_event_cursors set account_id = ${other.accountId}
              where session_id = ${damaged.id}`;
          });
        await expect(read(scope, damaged.id, parent.id)).rejects.toThrow(
          `Session event cursor invariant failed for session ${damaged.id}`,
        );
      }, 60_000);

  test("controls leave out a missing chat, but not a missing parent", async () => {
    const scope = await workspace();
    const parent = await chat(scope, "parent");
    const child = await chat(scope, "child", parent.id);
    const healthy = await chat(scope, "healthy");
    const evaluators = [
      (targets: string[]) =>
        withWorkspaceRls(db, scope.workspaceId, async (tx) => [
          ...(
            await evaluateSessionControls(tx, scope.workspaceId, targets, {
              lock: "none",
              omitMissing: true,
            })
          ).keys(),
        ]),
      (targets: string[]) =>
        withWorkspaceRls(db, scope.workspaceId, async (tx) => [
          ...(
            await evaluateSessionDiscoveryControls(tx, scope.workspaceId, targets, {
              omitMissing: true,
            })
          ).keys(),
        ]),
    ];
    for (const evaluate of evaluators) {
      expect(await evaluate([crypto.randomUUID()])).toEqual([]);
      expect(await evaluate([healthy.id, crypto.randomUUID()])).toEqual([healthy.id]);
    }
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from sessions where id = ${parent.id}`;
    });
    for (const evaluate of evaluators) {
      await expect(evaluate([child.id])).rejects.toThrow();
      await expect(evaluate([child.id, healthy.id])).rejects.toThrow();
    }
  }, 60_000);
});

test("a list reads its chats once when none is deleted", async () => {
  const scope = await workspace();
  for (const name of ["a", "b", "c"]) await chat(scope, name);
  const driver = (db as unknown as { $client: postgres.Sql }).$client;
  const previous = driver.options.debug;
  const queries: string[] = [];
  driver.options.debug = (_connection, query) => queries.push(query);
  try {
    await listSessions(db, scope.workspaceId);
  } finally {
    driver.options.debug = previous;
  }
  // The deletion check is the only read that selects nothing but the id.
  expect(queries.length).toBeGreaterThan(0);
  expect(queries.filter((query) => query.startsWith('select "id" from "sessions"'))).toEqual([]);
}, 60_000);
