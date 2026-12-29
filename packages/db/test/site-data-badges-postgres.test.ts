// Migrations 1725-1729: app sidebar badges. A collection's badge rule counts
// matching records (kept on write in site_data_badge_matches) and marks the
// app changed since each person last opened it; mute is per person.
import { ownPrivateSubject } from "../src/private-subject";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  createDb,
  createPostgresSiteDataStore,
  createWorkspace,
  createWorkspaceArtifact,
  listAppBadges,
  anyVisibleBadgeApp,
  recordSiteOpened,
  setSiteSidebarState,
  SiteDataError,
  type DbClient,
  type SessionListDatabaseChange,
  type SiteDataCaller,
  type SiteDataLimits,
} from "../src/index";
import { createSessionListChangeSource } from "../src/session-list-notifications";

const limits: SiteDataLimits = {
  recordBytesPerSite: 1_000_000,
  maxRecordBytes: 10_000,
  maxCollectionsPerSite: 5,
  fileBytesPerSite: 1_000_000,
  maxFileBytes: 100_000,
  workspaceBytes: 10_000_000,
  maxRecordsPerCollection: 1_000,
  viewerWritesPerMinute: 10_000,
  siteWritesPerMinute: 10_000,
  viewerReadsPerMinute: 10_000,
  managerWritesPerMinute: 10_000,
  siteValidationMsPerMinute: 5_000,
  workspaceValidationMsPerMinute: 20_000,
};

let shared: SharedTestDatabase;
let client: DbClient;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("migration-1725-app-sidebar-badges");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 4 });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

async function workspace() {
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('App badges') returning id`;
  const accountId = String(account!.id);
  const workspaceId = (await createWorkspace(client.db, { accountId, name: "App badges" })).id;
  return { accountId, workspaceId };
}

async function app(
  scope: { accountId: string; workspaceId: string },
  audience: { ownerSubjectId: string } | null = null,
) {
  const created = await createWorkspaceArtifact(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    artifactId: crypto.randomUUID(),
    slug: `badges-${crypto.randomUUID().slice(0, 8)}`,
    title: "Agent work",
    description: null,
    visibility: audience ? "user_private" : "workspace_shared",
    ownerSubjectId: audience?.ownerSubjectId ?? null,
    contentKey: `badges/${crypto.randomUUID()}.html`,
    contentSha256: "a".repeat(64),
    sizeBytes: 16,
    sourceKey: null,
    sourceSha256: null,
    sourceSizeBytes: null,
    operationKey: crypto.randomUUID(),
    actorSubjectId: audience?.ownerSubjectId ?? "owner",
    sourceSessionId: null,
    sourceTurnId: null,
    sourceAttemptId: null,
    sourceExecutionGeneration: null,
    sourceToolName: null,
    persistContent: async () => undefined,
    discardContent: async () => undefined,
  });
  const siteId = created.artifact.id;
  const as = (subjectId: string, actor = `user:${subjectId}`): SiteDataCaller => ({
    ...scope,
    siteId,
    role: "manager",
    principal: `user:${subjectId}`,
    actor,
    framed: false,
  });
  return { siteId, as };
}

const store = () => createPostgresSiteDataStore(client.db);

const WORK_BADGE = {
  count: {
    where: [
      { field: "request", op: "exists" as const, value: true },
      { field: "handledAt", op: "exists" as const, value: false },
    ],
  },
  dot: true as const,
};

async function badgeOf(scope: { workspaceId: string }, subjectId: string, siteId: string) {
  const badges = await listAppBadges(client.db, { workspaceId: scope.workspaceId, subjectId });
  return badges.find((badge) => badge.appId === siteId) ?? null;
}

test("the badge tables are FORCE RLS with a workspace policy", async () => {
  const rows = await shared.admin<
    Array<{ relrowsecurity: boolean; relforcerowsecurity: boolean; policies: number }>
  >`select c.relrowsecurity, c.relforcerowsecurity,
      (select count(*)::int from pg_policies p where p.tablename = c.relname) as policies
    from pg_class c
    where c.relname in ('site_data_badge_matches', 'site_data_badge_changes') and c.relkind = 'r'`;
  expect([...rows]).toEqual([
    { relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
    { relrowsecurity: true, relforcerowsecurity: true, policies: 1 },
  ]);
  const [index] = await shared.admin<Array<{ indexdef: string }>>`
    select indexdef from pg_indexes where indexname = 'site_data_collections_badge_idx'`;
  expect(index?.indexdef).toContain("WHERE (badge IS NOT NULL)");
});

test("counts follow agent writes with the app closed; opening clears the dot; mute is personal", async () => {
  const scope = await workspace();
  const { siteId, as } = await app(scope);
  const data = store();
  const agent = as("p1", "agent:session:1");
  await data.defineCollection(
    as("p1"),
    { name: "work", accessMode: "shared", badge: WORK_BADGE },
    limits,
  );
  await data.defineCollection(
    as("p1"),
    {
      name: "decisions",
      accessMode: "shared",
      badge: { count: { where: [{ field: "status", op: "eq", value: "open" }] } },
    },
    limits,
  );
  // A badge app with nothing yet still lists, so the menu can offer Mute.
  expect(await badgeOf(scope, "p1", siteId)).toEqual({
    appId: siteId,
    count: 0,
    dot: false,
    muted: false,
  });
  const written = await data.write(
    agent,
    [
      { op: "put", collection: "work", key: "a", data: { title: "A", request: { q: "?" } } },
      { op: "put", collection: "work", key: "b", data: { title: "B" } },
      { op: "put", collection: "decisions", key: "d1", data: { status: "open" } },
      { op: "put", collection: "decisions", key: "d2", data: { status: "done" } },
    ],
    { limits },
  );
  expect(written.results).toHaveLength(4);
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 2, dot: true });
  // Another person sees the same count and their own dot.
  expect(await badgeOf(scope, "p2", siteId)).toMatchObject({ count: 2, dot: true });

  await recordSiteOpened(client.db, {
    workspaceId: scope.workspaceId,
    subjectId: "p1",
    viewer: { privateSubject: ownPrivateSubject("p1") },
    siteId,
  });
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 2, dot: false });
  expect(await badgeOf(scope, "p2", siteId)).toMatchObject({ dot: true });

  // The person acts: the request is handled and the decision closed.
  await data.write(
    as("p1"),
    [
      { op: "patch", collection: "work", key: "a", data: { handledAt: "2026-12-04T10:00:00Z" } },
      { op: "patch", collection: "decisions", key: "d1", data: { status: "done" } },
    ],
    { limits },
  );
  // Their own change sets no dot for them.
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 0, dot: false });

  // An agent changes a work card: the dot comes back; a delete lowers the count.
  await data.write(
    agent,
    [
      { op: "patch", collection: "work", key: "b", data: { request: { q: "again" } } },
      { op: "insert", collection: "decisions", key: "d3", data: { status: "open" } },
    ],
    { limits },
  );
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 2, dot: true });
  await data.write(agent, [{ op: "delete", collection: "decisions", key: "d3" }], { limits });
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 1 });
  // A change to decisions alone (no dot rule) leaves a cleared dot cleared.
  await recordSiteOpened(client.db, {
    workspaceId: scope.workspaceId,
    subjectId: "p1",
    viewer: { privateSubject: ownPrivateSubject("p1") },
    siteId,
  });
  await data.write(
    agent,
    [{ op: "put", collection: "decisions", key: "d4", data: { status: "open" } }],
    {
      limits,
    },
  );
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 2, dot: false });

  const muted = await setSiteSidebarState(client.db, {
    workspaceId: scope.workspaceId,
    subjectId: "p1",
    viewer: { privateSubject: ownPrivateSubject("p1") },
    siteId,
    badgeMuted: true,
  });
  expect(muted).toMatchObject({ badgeMuted: true, pinned: false, archived: false });
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 2, muted: true });
  expect(await badgeOf(scope, "p2", siteId)).toMatchObject({ muted: false });
  // Pinning keeps the mute; unmuting keeps the pin.
  await setSiteSidebarState(client.db, {
    workspaceId: scope.workspaceId,
    subjectId: "p1",
    viewer: { privateSubject: ownPrivateSubject("p1") },
    siteId,
    pinned: true,
  });
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ muted: true });
  expect(
    await setSiteSidebarState(client.db, {
      workspaceId: scope.workspaceId,
      subjectId: "p1",
      viewer: { privateSubject: ownPrivateSubject("p1") },
      siteId,
      badgeMuted: false,
    }),
  ).toMatchObject({ badgeMuted: false, pinned: true });

  // Clearing a collection drops its matches; the open work card still counts.
  await data.resetCollection(as("p1"), "decisions");
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 1 });
  await data.deleteCollection(as("p1"), "work");
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 0 });
});

test("counts and dots cover only records the person can read, in apps they can see", async () => {
  const scope = await workspace();
  const { siteId, as } = await app(scope);
  const data = store();
  await data.defineCollection(
    as("p1"),
    {
      name: "tasks",
      accessMode: "per_viewer",
      badge: { count: { where: [{ field: "done", op: "eq", value: false }] }, dot: true },
    },
    limits,
  );
  // An agent writes for p1 and for p2: each counts only their own.
  await data.write(
    as("p1", "agent:session:1"),
    [
      { op: "insert", collection: "tasks", data: { done: false } },
      { op: "insert", collection: "tasks", data: { done: false } },
    ],
    { limits },
  );
  await data.write(
    as("p2", "agent:session:2"),
    [{ op: "insert", collection: "tasks", data: { done: false } }],
    {
      limits,
    },
  );
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 2, dot: true });
  expect(await badgeOf(scope, "p2", siteId)).toMatchObject({ count: 1, dot: true });
  // p3 has no records: nothing to count, and other people's changes are not theirs.
  expect(await badgeOf(scope, "p3", siteId)).toMatchObject({ count: 0, dot: false });
  // p2 writing their own record sets no dot for p1.
  await recordSiteOpened(client.db, {
    workspaceId: scope.workspaceId,
    subjectId: "p1",
    viewer: { privateSubject: ownPrivateSubject("p1") },
    siteId,
  });
  await data.write(as("p2"), [{ op: "insert", collection: "tasks", data: { done: false } }], {
    limits,
  });
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 2, dot: false });

  // An "Only me" app of p1 never reaches p2, not even as a hint.
  const mine = await app(scope, { ownerSubjectId: "p1" });
  await data.defineCollection(
    mine.as("p1"),
    { name: "inbox", accessMode: "shared", badge: { count: {} } },
    limits,
  );
  await data.write(mine.as("p1", "agent:x"), [{ op: "insert", collection: "inbox", data: {} }], {
    limits,
  });
  expect(await badgeOf(scope, "p1", mine.siteId)).toMatchObject({ count: 1 });
  expect(await badgeOf(scope, "p2", mine.siteId)).toBeNull();
  expect(
    await anyVisibleBadgeApp(client.db, {
      workspaceId: scope.workspaceId,
      subjectId: "p2",
      siteIds: [mine.siteId],
    }),
  ).toBe(false);
  expect(
    await anyVisibleBadgeApp(client.db, {
      workspaceId: scope.workspaceId,
      subjectId: "p2",
      siteIds: [mine.siteId, siteId, "not-a-uuid"],
    }),
  ).toBe(true);
  // Another workspace's person sees nothing of it.
  const other = await workspace();
  expect(
    await listAppBadges(client.db, { workspaceId: other.workspaceId, subjectId: "p1" }),
  ).toEqual([]);
});

test("defining a rule counts existing records; removing it clears them; counts cap at 100", async () => {
  const scope = await workspace();
  const { siteId, as } = await app(scope);
  const data = store();
  await data.defineCollection(as("p1"), { name: "queue", accessMode: "shared" }, { ...limits });
  const ops = Array.from({ length: 100 }, (_, index) => ({
    op: "insert" as const,
    collection: "queue",
    data: { n: index, state: index % 2 === 0 ? "open" : "closed" },
  }));
  await data.write(as("p1", "agent:a"), ops, { limits });
  await data.write(as("p1", "agent:a"), ops, { limits });
  // No rule yet: no badge.
  expect(await badgeOf(scope, "p1", siteId)).toBeNull();
  const defined = await data.defineCollection(
    as("p1"),
    {
      name: "queue",
      accessMode: "shared",
      badge: { count: { where: [{ field: "state", op: "eq", value: "open" }] } },
    },
    limits,
  );
  expect(defined.collection.badge).toEqual({
    count: { where: [{ field: "state", op: "eq", value: "open" }] },
  });
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 100 });
  // Two counting collections still show at most 100.
  await data.defineCollection(
    as("p1"),
    { name: "queue", accessMode: "shared", badge: { count: {} } },
    limits,
  );
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 100 });
  // Omitting badge keeps the rule; null removes it.
  await data.defineCollection(as("p1"), { name: "queue", accessMode: "shared" }, limits);
  expect((await data.getCollection(as("p1"), "queue"))?.badge).toEqual({ count: { where: [] } });
  await data.defineCollection(
    as("p1"),
    { name: "queue", accessMode: "shared", badge: null },
    limits,
  );
  expect(await badgeOf(scope, "p1", siteId)).toBeNull();
  const [left] = await shared.admin<Array<{ n: number }>>`
    select count(*)::int as n from site_data_badge_matches where workspace_id = ${scope.workspaceId}`;
  expect(left?.n).toBe(0);
});

test("badge rules refuse time- and reader-dependent filters and unknown settings", async () => {
  const scope = await workspace();
  const { as } = await app(scope);
  const data = store();
  const define = (badge: unknown) =>
    data.defineCollection(
      as("p1"),
      { name: "c", accessMode: "shared", badge: badge as never },
      limits,
    );
  for (const badge of [
    { count: { where: [{ field: "$createdAt", op: "gt", value: "$now-1d" }] } },
    { count: { where: [{ field: "due", op: "lt", value: "$now" }] } },
    { count: { where: [{ field: "$owner", op: "eq", value: "me" }] } },
    { count: { where: [{ field: "$owner", op: "in", value: ["me"] }] } },
    // A write that leaves the data as it was moves these without the badge.
    { count: { where: [{ field: "$version", op: "gte", value: 2 }] } },
    { count: { where: [{ field: "$updatedAt", op: "gt", value: "2026-01-01T00:00:00Z" }] } },
    { count: { where: [{ field: "a", op: "near", value: 1 }] } },
    { count: { where: [{ field: "a..b", op: "eq", value: 1 }] } },
    { count: { where: [] }, extra: true },
    { dot: "yes" },
    // A rule asking for nothing is refused, so a typo never removes a rule.
    { dot: false },
    {},
    "badge",
  ]) {
    const error = await define(badge).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SiteDataError);
    expect((error as SiteDataError).code).toBe("validation");
  }
  expect((await define(null)).collection.badge).toBeNull();
});

test("badge writes, opens and mutes hint the session-list channel with the app id", async () => {
  const scope = await workspace();
  const { siteId, as } = await app(scope);
  const data = store();
  await data.defineCollection(
    as("p1"),
    { name: "work", accessMode: "shared", badge: WORK_BADGE },
    limits,
  );
  await data.defineCollection(as("p1"), { name: "plain", accessMode: "shared" }, limits);
  const source = createSessionListChangeSource(shared.appUrl, { reconnectDelayMs: 50 });
  const seen: SessionListDatabaseChange[] = [];
  const state = { connected: false };
  const stop = source.subscribe((event) => {
    if (event.type === "connected") state.connected = true;
    if (event.type === "change" && event.change.workspaceId === scope.workspaceId)
      seen.push(event.change);
  });
  try {
    for (let tries = 0; !state.connected && tries < 200; tries++) await Bun.sleep(25);
    expect(state.connected).toBe(true);
    // A collection without a badge rule sends no hint.
    await data.write(as("p1", "agent:a"), [{ op: "insert", collection: "plain", data: {} }], {
      limits,
    });
    await data.write(as("p1", "agent:a"), [{ op: "insert", collection: "work", data: {} }], {
      limits,
    });
    await setSiteSidebarState(client.db, {
      workspaceId: scope.workspaceId,
      subjectId: "p1",
      viewer: { privateSubject: ownPrivateSubject("p1") },
      siteId,
      badgeMuted: true,
    });
    for (let tries = 0; seen.length < 2 && tries < 200; tries++) await Bun.sleep(25);
    expect(seen).toEqual([
      {
        schema: expect.any(String),
        workspaceId: scope.workspaceId,
        sessionId: null,
        subjectId: null,
        all: false,
        appBadges: siteId,
      },
      {
        schema: expect.any(String),
        workspaceId: scope.workspaceId,
        sessionId: null,
        subjectId: "p1",
        all: false,
        appBadges: siteId,
      },
    ]);
  } finally {
    stop();
    await source.close();
  }
});

test("a write that fails leaves the matches as they were", async () => {
  const scope = await workspace();
  const { siteId, as } = await app(scope);
  const data = store();
  await data.defineCollection(
    as("p1"),
    { name: "work", accessMode: "shared", badge: WORK_BADGE },
    limits,
  );
  await data.write(
    as("p1", "agent:a"),
    [{ op: "put", collection: "work", key: "a", data: { request: 1 } }],
    {
      limits,
    },
  );
  const failed = await data
    .write(
      as("p1", "agent:a"),
      [
        { op: "patch", collection: "work", key: "a", data: { handledAt: "now" } },
        { op: "patch", collection: "work", key: "missing", data: {} },
      ],
      { limits },
    )
    .catch((error: unknown) => error);
  expect(failed).toBeInstanceOf(SiteDataError);
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 1 });
});

test("the dot keeps someone else's change past the person's own write; refreshes and an unchanged rule change nothing", async () => {
  const scope = await workspace();
  const { siteId, as } = await app(scope);
  const data = store();
  await data.defineCollection(
    as("p1"),
    { name: "work", accessMode: "shared", badge: WORK_BADGE },
    limits,
  );
  const open = (subjectId: string) =>
    recordSiteOpened(client.db, {
      workspaceId: scope.workspaceId,
      subjectId,
      viewer: { privateSubject: ownPrivateSubject(subjectId) },
      siteId,
    });
  await open("p1");
  await data.write(
    as("p1", "agent:a"),
    [{ op: "put", collection: "work", key: "a", data: { request: 1 } }],
    { limits },
  );
  // p1 writes through the API without opening the app: the agent's change stays unseen.
  await data.write(as("p1"), [{ op: "put", collection: "work", key: "b", data: {} }], { limits });
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 1, dot: true });
  expect(await badgeOf(scope, "p2", siteId)).toMatchObject({ dot: true });
  await open("p1");
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ dot: false });
  // A sync putting the same data again changes nothing.
  await data.write(
    as("p1", "agent:a"),
    [{ op: "put", collection: "work", key: "a", data: { request: 1 } }],
    { limits },
  );
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 1, dot: false });
  // Giving the same rule again does not recount; removing it and giving it again does.
  await shared.admin`delete from site_data_badge_matches where workspace_id = ${scope.workspaceId}`;
  await data.defineCollection(
    as("p1"),
    { name: "work", accessMode: "shared", badge: WORK_BADGE },
    limits,
  );
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 0 });
  await data.defineCollection(
    as("p1"),
    { name: "work", accessMode: "shared", badge: null },
    limits,
  );
  await data.defineCollection(
    as("p1"),
    { name: "work", accessMode: "shared", badge: WORK_BADGE },
    limits,
  );
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 1 });
});

test("an open during a write waits for it, so it never acknowledges an uncommitted change", async () => {
  const scope = await workspace();
  const { siteId, as } = await app(scope);
  const data = store();
  await data.defineCollection(
    as("p1"),
    { name: "work", accessMode: "shared", badge: { dot: true } },
    limits,
  );
  await data.write(as("p1"), [{ op: "put", collection: "work", key: "a", data: {} }], { limits });
  const open = () =>
    recordSiteOpened(client.db, {
      workspaceId: scope.workspaceId,
      subjectId: "p1",
      viewer: { privateSubject: ownPrivateSubject("p1") },
      siteId,
    });
  await open();
  // A writer on another connection holds the app's write lock and has
  // stamped its change, but not committed, when the person opens the app.
  let opening: Promise<unknown> | null = null;
  let opened = false;
  await shared.admin.begin(async (tx) => {
    await tx`select 1 from site_data_usage
      where workspace_id = ${scope.workspaceId} and site_id = ${siteId} for update`;
    await tx`update site_data_badge_changes
      set others_changed_at = changed_at, changed_at = clock_timestamp(), changed_by = 'agent:late'
      where workspace_id = ${scope.workspaceId} and owner_principal = '*'`;
    opening = open().then(() => (opened = true));
    await Bun.sleep(300);
    expect(opened).toBe(false);
  });
  await opening;
  // The open is stamped after the change committed, so it acknowledges it.
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ dot: false });
  // A change after the open shows the dot again.
  await data.write(as("p2", "agent:b"), [{ op: "put", collection: "work", key: "b", data: {} }], {
    limits,
  });
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ dot: true });
});

test("counts follow each access mode's reach, include guests' records and skip archived apps", async () => {
  const scope = await workspace();
  const { siteId, as } = await app(scope);
  const data = store();
  const all = { count: {} };
  await data.defineCollection(
    as("p1"),
    { name: "board", accessMode: "shared_read", badge: all },
    limits,
  );
  await data.defineCollection(
    as("p1"),
    { name: "forms", accessMode: "append_only", badge: all },
    limits,
  );
  await data.defineCollection(
    as("p1"),
    { name: "notes", accessMode: "per_viewer", privateRecords: true, badge: all },
    limits,
  );
  await data.defineCollection(
    as("p1"),
    { name: "guestbook", accessMode: "shared", guestAccess: "append", badge: all },
    limits,
  );
  await data.defineCollection(
    as("p1"),
    { name: "intake", accessMode: "append_only", guestAccess: "append", badge: { dot: true } },
    limits,
  );
  await data.write(as("p1"), [{ op: "insert", collection: "board", data: {} }], { limits });
  await data.write(
    as("p2"),
    [
      { op: "insert", collection: "forms", data: {} },
      { op: "insert", collection: "notes", data: {} },
    ],
    { limits },
  );
  await data.write(
    {
      ...as("p1"),
      role: "viewer",
      principal: "guest:visitor",
      actor: "guest:visitor",
      framed: true,
      guest: true,
    },
    [
      { op: "insert", collection: "guestbook", data: {} },
      { op: "insert", collection: "intake", data: {} },
    ],
    { limits },
  );
  // A guest has no sidebar, so their own records get no dot stamp.
  const [guestStamps] = await shared.admin<Array<{ n: number }>>`
    select count(*)::int as n from site_data_badge_changes
    where workspace_id = ${scope.workspaceId} and owner_principal not like 'user:%'
      and owner_principal <> '*'`;
  expect(guestStamps?.n).toBe(0);
  // p1 manages the app, yet counts only what its pages show p1: not p2's own records.
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 2 });
  expect(await badgeOf(scope, "p2", siteId)).toMatchObject({ count: 4 });
  await shared.admin`update workspace_artifacts set status = 'archived' where id = ${siteId}`;
  expect(await badgeOf(scope, "p2", siteId)).toBeNull();
});

test("own-record collections hint only the owners, and only when a badge may change", async () => {
  const scope = await workspace();
  const { siteId, as } = await app(scope);
  const data = store();
  await data.defineCollection(
    as("p1"),
    {
      name: "tasks",
      accessMode: "per_viewer",
      badge: { count: { where: [{ field: "done", op: "eq", value: false }] }, dot: true },
    },
    limits,
  );
  await data.defineCollection(
    as("p1"),
    { name: "work", accessMode: "shared", badge: WORK_BADGE },
    limits,
  );
  const source = createSessionListChangeSource(shared.appUrl, { reconnectDelayMs: 50 });
  const seen: SessionListDatabaseChange[] = [];
  const state = { connected: false };
  const stop = source.subscribe((event) => {
    if (event.type === "connected") state.connected = true;
    if (event.type === "change" && event.change.workspaceId === scope.workspaceId)
      seen.push(event.change);
  });
  try {
    for (let tries = 0; !state.connected && tries < 200; tries++) await Bun.sleep(25);
    expect(state.connected).toBe(true);
    const agent = as("p2", "agent:a");
    await data.write(agent, [{ op: "put", collection: "tasks", key: "t", data: { done: false } }], {
      limits,
    });
    // The same writer again, moments later, with the count unchanged: no hint.
    await data.write(
      agent,
      [{ op: "patch", collection: "tasks", key: "t", data: { note: "more" } }],
      { limits },
    );
    // A steady writer still hints once its last hint is old, however recent
    // its last stamp.
    await shared.admin`update site_data_badge_changes
      set hinted_at = hinted_at - interval '6 seconds'
      where workspace_id = ${scope.workspaceId}`;
    await data.write(
      agent,
      [{ op: "patch", collection: "tasks", key: "t", data: { note: "again" } }],
      { limits },
    );
    // Then a shared collection's change hints everyone.
    await data.write(agent, [{ op: "insert", collection: "work", data: {} }], { limits });
    for (let tries = 0; seen.length < 3 && tries < 200; tries++) await Bun.sleep(25);
    await Bun.sleep(100);
    expect(seen.map((change) => [change.subjectId, change.appBadges])).toEqual([
      ["p2", siteId],
      ["p2", siteId],
      [null, siteId],
    ]);
  } finally {
    stop();
    await source.close();
  }
  expect(await badgeOf(scope, "p2", siteId)).toMatchObject({ count: 1, dot: true });
  expect(await badgeOf(scope, "p1", siteId)).toMatchObject({ count: 0 });
});
