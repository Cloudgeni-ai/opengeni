// opengeni:test-bounds-tolerate-load: the one bound is a page's row count
import { ownPrivateSubject } from "../src/private-subject";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import {
  appendSessionEvents,
  ChannelNotFoundError,
  createChannel,
  createDb,
  deleteChannel,
  createSession,
  ensureManagedAccessForUser,
  decodeSessionListCursor,
  getSessionForSubject,
  getWorkspaceGrant,
  grantWorkspaceAccess,
  listSessionsForSubject,
  listSessionEntriesForSubject,
  listSessionDiscoverySummaries,
  removeWorkspaceMember,
  reapExpiredSessionListSnapshots,
  sessionAuthorizationScopeFilter,
  sessionTreeStatsForSessions,
  SessionListAccessError,
  SessionListCursorError,
  SessionListCursorExpiredError,
  SessionPinAccessError,
  SessionPinVersionConflictError,
  SessionAttentionVersionConflictError,
  requestSessionArchive,
  undoSessionArchive,
  SessionArchiveFinalError,
  SessionArchiveBlockedError,
  SessionArchivedPinError,
  setSessionAttention,
  setSessionChannel,
  setSessionPin,
  listVisibleSessionInvalidationHints,
  recordSiteOpened,
  listSiteProjectConversationIds,
  moveSiteToProject,
  setSiteSidebarState,
  publishWorkspaceArtifactVersion,
  rollbackWorkspaceArtifact,
  setWorkspaceArtifactStatus,
  updateWorkspaceArtifactAvatar,
  WorkspaceArtifactNotFoundError,
  SITE_CONVERSATION_GROUP_LIMIT,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
  withWorkspaceRls,
  withSessionRlsActorContext,
  withWorkspaceSubjectRls,
  type Database,
  type DbClient,
} from "../src/index";
import { sql, type SQL } from "drizzle-orm";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;
let db: Database;
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

async function freshWorkspace(
  workspaceSettings: Parameters<typeof admin.json>[0] = {},
): Promise<{ accountId: string; workspaceId: string }> {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('session-pins-account') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name, settings)
    values (${account!.id}, 'session-pins-workspace', ${admin.json(workspaceSettings)}) returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id) values (${workspace!.id}, ${account!.id})`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

/** Archive (or undo) a root chat for everyone, as the chat Archive action does. */
async function archiveChat(input: {
  accountId?: string;
  workspaceId: string;
  subjectId: string;
  sessionId: string;
  archived: boolean;
  expectedVersion?: number;
  now?: Date;
}) {
  const accountId =
    input.accountId ??
    (
      await admin<{ account_id: string }[]>`
        select account_id from workspaces where id = ${input.workspaceId}`
    )[0]!.account_id;
  const scope = { accountId, workspaceId: input.workspaceId, sessionId: input.sessionId };
  // These fixtures archive whole trees on purpose, sub-chats at work included.
  const tree = await admin<{ id: string }[]>`
    select id from sessions where workspace_id = ${input.workspaceId}
      and root_session_id = ${input.sessionId}`;
  return input.archived
    ? await requestSessionArchive(
        db,
        {
          ...scope,
          subjectId: input.subjectId,
          confirmActiveSubChats: tree.map((row) => row.id),
        },
        input.now,
      )
    : await undoSessionArchive(db, scope, input.now);
}

async function session(input: {
  accountId: string;
  workspaceId: string;
  message: string;
  parentSessionId?: string;
  channelId?: string | null;
  createdBy?: { kind: "subject" | "service"; subjectId: string; label?: string };
  metadata?: Record<string, unknown>;
  privateOwnerSubjectId?: string;
}) {
  const create = () =>
    createSession(db, {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      initialMessage: input.message,
      resources: [],
      metadata: input.metadata ?? {},
      model: "test-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
      ...(input.parentSessionId ? { parentSessionId: input.parentSessionId } : {}),
      ...(input.channelId !== undefined ? { channelId: input.channelId } : {}),
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
      ...(input.privateOwnerSubjectId
        ? {
            visibility: "user_private" as const,
            subjectId: input.privateOwnerSubjectId,
          }
        : {}),
    });
  return input.privateOwnerSubjectId
    ? withSessionRlsActorContext({ subjectId: input.privateOwnerSubjectId }, create)
    : create();
}

async function siteViewerWorkspace() {
  const userId = crypto.randomUUID();
  const access = await ensureManagedAccessForUser(db, {
    userId,
    email: `${userId}@example.test`,
    name: "Site list owner",
  });
  const grant = access.workspaceGrants.find(
    (item) => item.workspaceId === access.defaultWorkspaceId,
  )!;
  return {
    workspace: { accountId: grant.accountId, workspaceId: grant.workspaceId },
    subjectId: grant.subjectId,
  };
}

/** Removal now requires an explicit administering actor (migration 0278). */
async function removeMemberAsAdmin(
  handle: Database,
  workspace: { accountId: string; workspaceId: string },
  targetSubjectId: string,
): Promise<boolean> {
  const actorSubjectId = `user:remover-${crypto.randomUUID()}`;
  await grantWorkspaceAccess(handle, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    subjectId: actorSubjectId,
    permissions: ["workspace:admin"],
  });
  return await removeWorkspaceMember(handle, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    actorSubjectId,
    targetSubjectId,
  });
}

async function grantMember(
  workspace: { accountId: string; workspaceId: string },
  subjectId: string,
): Promise<void> {
  await grantWorkspaceAccess(db, {
    ...workspace,
    subjectId,
    permissions: ["sessions:read"],
  });
}

async function executeSessionActivity(workspaceId: string, statement: SQL): Promise<void> {
  await withWorkspaceSessionActivityRls(db, workspaceId, async (scoped) => {
    await scoped.execute(statement);
  });
}

async function waitForAdvisoryWait(
  connection: postgres.Sql,
  classId: number,
  objectId: number,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await connection<{ waiting: boolean }[]>`
      select exists (
        select 1
        from pg_locks
        where locktype = 'advisory'
          and classid = ${classId}
          and objid = ${objectId}
          and not granted
      ) as waiting`;
    if (row?.waiting) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for advisory lock ${classId}/${objectId}`);
}

async function waitForDatabaseQueryWait(
  connection: postgres.Sql,
  queryFragment: string,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await connection<{ waiting: boolean }[]>`
      select exists (
        select 1
        from pg_stat_activity
        where datname = current_database()
          and pid <> pg_backend_pid()
          and wait_event_type = 'Lock'
          and query like ${`%${queryFragment}%`}
      ) as waiting`;
    if (row?.waiting) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for database query containing ${queryFragment}`);
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-pins");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error(
        "[session-pins] OPENGENI_REQUIRE_REAL_DB=1 but the real PostgreSQL harness is unavailable",
      );
    }
    available = false;
    // eslint-disable-next-line no-console
    console.warn("[session-pins] docker unavailable, skipping");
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

describe("session pins (real PostgreSQL + FORCE RLS)", () => {
  test("totals materialization preserves private, workspace and exact-target boundaries", async () => {
    if (!available) return;
    const { workspace, subjectId: owner } = await siteViewerWorkspace();
    const viewer = `user:totals-viewer-${crypto.randomUUID()}`;
    await grantMember(workspace, viewer);
    const root = await session({ ...workspace, message: "shared totals root" });
    const child = await session({
      ...workspace,
      message: "shared attention",
      parentSessionId: root.id,
    });
    const privateRoot = await session({
      ...workspace,
      message: "private totals root",
      privateOwnerSubjectId: owner,
      createdBy: { kind: "subject", subjectId: owner },
    });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      update sessions set status='requires_action' where id in (${child.id}, ${privateRoot.id})`,
    );
    const foreign = await freshWorkspace();
    const foreignRoot = await session({ ...foreign, message: "foreign totals root" });
    const foreignChild = await session({
      ...foreign,
      message: "foreign attention",
      parentSessionId: foreignRoot.id,
    });
    await executeSessionActivity(
      foreign.workspaceId,
      sql`
      update sessions set status='requires_action' where id=${foreignChild.id}`,
    );
    const options = {
      subjectId: viewer,
      parentSessionId: null,
      includeTotals: true,
      includePinned: false,
      limit: 1,
    };
    const visible = await listSessionEntriesForSubject(db, workspace.workspaceId, options);
    expect(visible.sessions.map((row) => row.id)).toEqual([root.id]);
    expect(visible.totals?.needsYouCount).toBe(1);
    expect(visible.totals?.groups).toHaveLength(1);
    expect(visible.totals?.groups[0]).toMatchObject({ total: 2, attention: 1 });
    const owned = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      subjectId: owner,
    });
    expect(owned.totals?.needsYouCount).toBe(2);
    expect(owned.totals?.groups[0]).toMatchObject({ total: 3, attention: 2 });
    const exact = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      authorizationScope: { kind: "scoped", rootSessionIds: [], sessionIds: [root.id] },
    });
    expect(exact.totals?.needsYouCount).toBe(0);
    expect(exact.totals?.groups[0]).toMatchObject({ total: 1, attention: 0 });
    const tree = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      authorizationScope: { kind: "scoped", rootSessionIds: [root.id], sessionIds: [] },
    });
    expect(tree.totals).toEqual(visible.totals);
    for (const rootSessionIds of [[], [privateRoot.id], [foreignRoot.id]]) {
      const denied = await listSessionEntriesForSubject(db, workspace.workspaceId, {
        ...options,
        authorizationScope: { kind: "scoped", rootSessionIds, sessionIds: [] },
      });
      expect(denied.sessions).toEqual([]);
      expect(denied.totals).toEqual({ needsYouCount: 0, groups: [] });
    }
  });

  test("complete totals and attention discovery survive small pages, pins and target grants", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:complete-attention";
    await grantMember(workspace, subjectId);
    const channel = await createChannel(db, { ...workspace, name: "Example project" });
    const root = await session({ ...workspace, message: "older root", channelId: channel.id });
    const child = await session({
      ...workspace,
      message: "pinned child",
      parentSessionId: root.id,
    });
    const grandchild = await session({
      ...workspace,
      message: "attention grandchild",
      parentSessionId: child.id,
    });
    const failedRoot = await session({ ...workspace, message: "failed root" });
    const failedChild = await session({
      ...workspace,
      message: "failed child",
      parentSessionId: failedRoot.id,
    });
    for (let i = 0; i < 6; i++) await session({ ...workspace, message: `new idle ${i}` });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      update sessions set status = case when id = ${grandchild.id} then 'requires_action' else 'failed' end
      where id in (${grandchild.id}, ${failedRoot.id}, ${failedChild.id})`,
    );
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: child.id,
      pinned: true,
    });
    const options = {
      subjectId,
      parentSessionId: null,
      includePinned: false,
      includeTotals: true,
      limit: 1,
    };
    const page = await listSessionEntriesForSubject(db, workspace.workspaceId, options);
    expect(page.sessions).toHaveLength(1);
    expect(page.totals?.needsYouCount).toBe(2);
    expect(page.totals?.groups.find((group) => group.channelId === channel.id)).toMatchObject({
      total: 1,
      attention: 0,
    });
    const attention = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      needsYouOnly: true,
    });
    expect(attention.needsYouOnly).toBe(true);
    const next = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      needsYouOnly: true,
      cursor: decodeSessionListCursor(attention.nextCursor!)!,
    });
    expect(new Set([...attention.sessions, ...next.sessions].map((row) => row.id))).toEqual(
      new Set([root.id, failedRoot.id]),
    );
    await expect(
      listSessionEntriesForSubject(db, workspace.workspaceId, {
        ...options,
        cursor: decodeSessionListCursor(attention.nextCursor!)!,
      }),
    ).rejects.toBeInstanceOf(SessionListCursorError);
    const target = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      ...options,
      authorizationScope: { kind: "scoped", rootSessionIds: [], sessionIds: [root.id] },
    });
    expect(target.totals?.needsYouCount).toBe(0);
    expect(target.totals?.groups[0]).toMatchObject({ total: 1, attention: 0 });
    expect(
      (
        await listSessionEntriesForSubject(db, workspace.workspaceId, {
          ...options,
          needsYouOnly: true,
          authorizationScope: { kind: "scoped", rootSessionIds: [], sessionIds: [root.id] },
        })
      ).sessions,
    ).toHaveLength(0);
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: failedRoot.id,
      pinned: true,
    });
    const pinned = await listSessionEntriesForSubject(db, workspace.workspaceId, options);
    expect(pinned.totals?.needsYouCount).toBe(2);
    expect(pinned.totals?.groups.reduce((n, group) => n + group.total, 0)).toBe(7);
    await archiveChat({
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: root.id,
      archived: true,
    });
    expect(
      (await listSessionEntriesForSubject(db, workspace.workspaceId, options)).totals
        ?.needsYouCount,
    ).toBe(1);
    await expect(
      listSessionEntriesForSubject(db, workspace.workspaceId, {
        ...options,
        subjectId: "user:unrelated",
      }),
    ).rejects.toBeInstanceOf(SessionListAccessError);
  });

  test("project chat counts equal the top-level chats each project's page lists", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:project-chat-counts";
    await grantMember(workspace, subjectId);
    const channel = await createChannel(db, { ...workspace, name: "Research" });
    const withSubAgents = await session({
      ...workspace,
      message: "project chat with sub-agents",
      channelId: channel.id,
    });
    const subAgent = await session({
      ...workspace,
      message: "sub-agent",
      parentSessionId: withSubAgents.id,
    });
    await session({ ...workspace, message: "nested sub-agent", parentSessionId: subAgent.id });
    await session({ ...workspace, message: "second project chat", channelId: channel.id });
    await session({ ...workspace, message: "third project chat", channelId: channel.id });
    const pinned = await session({ ...workspace, message: "pinned chat", channelId: channel.id });
    const archived = await session({
      ...workspace,
      message: "archived chat",
      channelId: channel.id,
    });
    const unfiled = await session({ ...workspace, message: "unfiled chat" });
    await session({ ...workspace, message: "unfiled sub-agent", parentSessionId: unfiled.id });
    await session({ ...workspace, message: "second unfiled chat" });
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: pinned.id,
      pinned: true,
    });
    await archiveChat({ ...workspace, subjectId, sessionId: archived.id, archived: true });

    const root = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      includePinned: false,
      includeTotals: true,
      limit: 1,
    });
    const group = (channelId: string | null) =>
      root.totals?.groups.find((each) => each.channelId === channelId);
    // `total` keeps counting sub-agent chats; `chats` counts the rows alone.
    expect(group(channel.id)).toMatchObject({ total: 5, chats: 3 });
    expect(group(null)).toMatchObject({ total: 3, chats: 2 });

    // Each project's own page, read to its end, lists exactly that many chats.
    const listed = async (channelId: string | null) => {
      const ids: string[] = [];
      let cursor: string | null = null;
      do {
        const page = await listSessionEntriesForSubject(db, workspace.workspaceId, {
          subjectId,
          parentSessionId: null,
          includePinned: false,
          channelId,
          limit: 2,
          ...(cursor ? { cursor: decodeSessionListCursor(cursor)! } : {}),
        });
        ids.push(...page.sessions.map((row) => row.id));
        cursor = page.nextCursor;
      } while (cursor);
      return ids;
    };
    expect(await listed(channel.id)).toHaveLength(group(channel.id)!.chats!);
    expect(await listed(null)).toHaveLength(group(null)!.chats!);
  });

  test("complete metadata exceeds painted-tree caps without hydrating configuration", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:large-metadata";
    await grantMember(workspace, subjectId);
    const root = await session({ ...workspace, message: "large root" });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      with generated as materialized (
        select gen_random_uuid() as id, ordinal from generate_series(1, 1536) ordinal
      )
      insert into sessions (id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy, parent_session_id, root_session_id, status)
      select generated.id, ${workspace.accountId}, ${workspace.workspaceId}, 'generated metadata fixture',
        'test-model', 'medium', 'standard', 'none', generated.id,
        jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null),
        case when generated.ordinal = 1024 then (select id from generated where ordinal = 1)
          when generated.ordinal <= 1024 then ${root.id}::uuid else null end,
        case when generated.ordinal <= 1024 then ${root.id}::uuid else generated.id end,
        case when generated.ordinal = 1024 then 'requires_action' else 'idle' end
      from generated
    `,
    );
    const page = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      includeTotals: true,
      limit: 1,
      includePinned: false,
    });
    expect(page.sessions).toHaveLength(1);
    expect(page.totals?.needsYouCount).toBe(1);
    expect(page.totals?.groups[0]).toMatchObject({ total: 1537, attention: 1 });
    expect(page.sessions[0]).not.toHaveProperty("initialMessage");
    const grantedRoots = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      includeTotals: true,
      authorizationScope: { kind: "scoped", rootSessionIds: [root.id], sessionIds: [] },
      limit: 1,
      includePinned: false,
    });
    expect(grantedRoots.totals?.groups[0]).toMatchObject({ total: 1025, attention: 1 });
    expect(grantedRoots.totals?.needsYouCount).toBe(1);
    const attention = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      needsYouOnly: true,
      includeTotals: true,
      includePinned: false,
    });
    expect(attention.sessions.map((row) => row.id)).toEqual([root.id]);
    expect(attention.totals?.groups[0]).toMatchObject({ total: 1025, attention: 1 });
    expect(attention.sessions[0]?.treeStats?.totalDescendants).toBe(1000);
    const pins = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      pinsOnly: true,
      includeTotals: true,
    });
    expect(pins.totals).toEqual(page.totals);
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: root.id,
      pinned: true,
    });
    const pinnedAttention = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      needsYouOnly: true,
      includeTotals: true,
      includePinned: true,
    });
    expect(pinnedAttention.sessions).toHaveLength(0);
    expect(pinnedAttention.pinned.map((row) => row.id)).toEqual([root.id]);
    expect(pinnedAttention.needsYouOnly).toBe(true);
    expect(pinnedAttention.totals?.needsYouCount).toBe(1);
    expect(pinnedAttention.pinned[0]?.treeStats?.totalDescendants).toBe(1000);
    expect(pinnedAttention.pinned[0]?.treeStats?.attentionDescendants).toBe(0);
  }, 60_000);

  test("compact pages retain authority and display state while excluding large configuration", async () => {
    if (!available) return;
    const { workspace, subjectId } = await siteViewerWorkspace();
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId,
      role: "owner",
      permissions: ["workspace:read", "sessions:read", "sessions:create", "sessions:control"],
    });
    const siteId = crypto.randomUUID();
    const root = await session({
      ...workspace,
      message: "Plan a generated example\0" + "x".repeat(32_768),
      metadata: {
        scheduledTaskId: "generated-task",
        _opengeniSiteOrigin: { siteId, title: "Example Site" },
        large: "x".repeat(65_536),
      },
      createdBy: { kind: "subject", subjectId, label: "Example member" },
      privateOwnerSubjectId: subjectId,
    });
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: root.id,
      pinned: true,
    });
    const options = { subjectId, pinsOnly: true, originSiteId: siteId };
    expect(
      (await listSessionEntriesForSubject(db, workspace.workspaceId, { subjectId, pinsOnly: true }))
        .pinned,
    ).toEqual([]);
    const full = await listSessionsForSubject(db, workspace.workspaceId, options);
    const compact = await listSessionEntriesForSubject(db, workspace.workspaceId, options);
    const row = compact.pinned[0]!;
    const { sessionListEntry } = await import("@opengeni/contracts/session-list-entries");
    // Only the compact projection reads the latest turn; this session has none.
    expect(row).toEqual({ ...sessionListEntry(full.pinned[0]!), latestTurn: null });
    expect(row.siteOrigin).toEqual({ siteId, title: "Example Site" });
    expect(row.scheduledTaskId).toBe("generated-task");
    expect(row.createdBy.label).toBe("Example member");
    // The row names its model for the sidebar hover without execution config.
    expect(row.model).toBe(full.pinned[0]!.model);
    expect(row.reasoningEffort).toBe(full.pinned[0]!.reasoningEffort);
    expect(row).not.toHaveProperty("metadata");
    expect(row).not.toHaveProperty("initialMessage");
    expect(row).not.toHaveProperty("tools");
    expect(full.pinned[0]!.initialMessage).toBe("Plan a generated example\0" + "x".repeat(32_768));
    expect(full.pinned[0]!.metadata.large).toHaveLength(65_536);
    const target = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      pinsOnly: true,
      originSiteId: siteId,
      authorizationScope: { kind: "scoped", rootSessionIds: [], sessionIds: [root.id] },
    });
    expect(target.pinned[0]?.treeStats?.totalDescendants).toBe(0);
    expect(target.pinned[0]?.parentSessionId).toBeNull();
    await expect(
      listSessionEntriesForSubject(db, workspace.workspaceId, { subjectId: "user:unrelated" }),
    ).rejects.toBeInstanceOf(SessionListAccessError);
  });

  test("keeps filtered row content from the same statement as page selection", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:filtered-selection-race";
    await grantMember(workspace, subjectId);
    const channel = await createChannel(db, { ...workspace, name: "Before move" });
    const target = await session({ ...workspace, message: "moving row", channelId: channel.id });
    let changed = false;
    const wrap = (value: any): any =>
      new Proxy(value, {
        get(proxiedQuery, property) {
          if (property === "transaction")
            return (callback: any, config: any) =>
              proxiedQuery.transaction((tx: any) => callback(wrap(tx)), config);
          if (property === "then" && typeof proxiedQuery.toSQL === "function") {
            return (resolve: any, reject: any) =>
              Promise.resolve(proxiedQuery)
                .then(async (rows: any) => {
                  const query = proxiedQuery.toSQL().sql;
                  if (
                    !changed &&
                    query.includes('order by "session_event_cursors"."activity_xid"') &&
                    query.includes(" limit ")
                  ) {
                    changed = true;
                    await setSessionChannel(db, {
                      workspaceId: workspace.workspaceId,
                      sessionId: targetId,
                      channelId: null,
                    });
                  }
                  return rows;
                })
                .then(resolve, reject);
          }
          const member = Reflect.get(proxiedQuery, property, proxiedQuery);
          if (typeof member !== "function") return member;
          return (...args: any[]) => {
            const result = member.apply(proxiedQuery, args);
            return result &&
              typeof result === "object" &&
              (typeof result.toSQL === "function" ||
                typeof result.select === "function" ||
                typeof result.from === "function")
              ? wrap(result)
              : result;
          };
        },
      });
    const targetId = target.id;
    const page = await listSessionsForSubject(wrap(db), workspace.workspaceId, {
      subjectId,
      channelId: channel.id,
      limit: 10,
    });
    expect(changed).toBe(true);
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0]!.channelId).toBe(channel.id);
    const fresh = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      channelId: channel.id,
    });
    expect(fresh.sessions).toHaveLength(0);
  }, 60_000);

  test("FK channel detachment advances activity even for rows outside an earlier scan", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const channel = await createChannel(db, { ...workspace, name: "Deleted concurrently" });
    const target = await session({
      ...workspace,
      message: "late channel attachment",
      channelId: channel.id,
    });
    const [before] =
      await admin`select activity_xid::text as revision from sessions where id = ${target.id}`;
    // The channel FK runs the same UPDATE channel_id = NULL for a row attached
    // after deleteChannel's preliminary scan. Only the FK statement sees it.
    await withWorkspaceSessionActivityRls(db, workspace.workspaceId, async (tx) => {
      await tx.execute(
        sql`delete from channels where id = ${channel.id} and workspace_id = ${workspace.workspaceId}`,
      );
    });
    const [after] =
      await admin`select activity_xid::text as revision, channel_id from sessions where id = ${target.id}`;
    expect(after!.channel_id).toBeNull();
    expect(BigInt(after!.revision)).toBeGreaterThan(BigInt(before!.revision));
  }, 60_000);

  test("ungated channel deletion stamps activity through FK detachment", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const channel = await createChannel(db, { ...workspace, name: "Old caller rollback" });
    const target = await session({
      ...workspace,
      message: "retained filing",
      channelId: channel.id,
    });
    const [before] = await admin`select activity_xid::text xid from sessions where id=${target.id}`;
    await withWorkspaceRls(db, workspace.workspaceId, async (tx) => {
      await tx.execute(sql`delete from channels where id = ${channel.id}`);
    });
    const [row] =
      await admin`select channel_id,activity_xid::text xid from sessions where id = ${target.id}`;
    expect(row!.channel_id).toBeNull();
    expect(BigInt(row!.xid)).toBeGreaterThan(BigInt(before!.xid));
  }, 60_000);

  test("uses a bounded creator-prefix index for sparse creator pages", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const target = await session({
      ...workspace,
      message: "older sparse creator",
      createdBy: { kind: "subject", subjectId: "user:sparse" },
    });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      insert into sessions (id, account_id, workspace_id, initial_message, model, reasoning_effort,
        latency_mode, sandbox_backend, sandbox_group_id, tool_policy, created_by_kind, created_by_subject_id)
      select generated.id, ${workspace.accountId}, ${workspace.workspaceId}, 'newer other creator',
        'test-model', 'medium', 'standard', 'none', generated.id,
        jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null), 'subject', 'user:other'
      from (select gen_random_uuid() as id from generate_series(1, 5000)) generated
    `,
    );
    await admin`analyze sessions`;
    await admin`analyze session_event_cursors`;
    // A list takes its order from the event cursors, so the index only has to
    // find the creator's chats among everybody else's.
    const sparsePage = sql`
      select sessions.id from sessions
      join session_event_cursors cursor on cursor.workspace_id = sessions.workspace_id
        and cursor.session_id = sessions.id
      where sessions.workspace_id = ${workspace.workspaceId}
        and sessions.created_by_kind = 'subject'
        and sessions.created_by_subject_id = 'user:sparse'
      order by cursor.activity_xid desc, cursor.activity_at desc, cursor.session_id desc limit 20`;
    const plan = await withWorkspaceSubjectRls(
      db,
      workspace.workspaceId,
      "user:sparse",
      async (tx) => await tx.execute(sql`explain (analyze, format json) ${sparsePage}`),
    );
    expect(JSON.stringify(plan)).toContain("sessions_workspace_creator_idx");
    const rows: Array<{ id: string }> = await withWorkspaceSubjectRls(
      db,
      workspace.workspaceId,
      "user:sparse",
      async (tx) =>
        await tx.execute<{
          id: string;
        }>(sparsePage),
    );
    expect(rows.map((row) => row.id)).toEqual([target.id]);
  }, 60_000);

  test("rejects an unbounded host authorization scope before issuing SQL", () => {
    expect(() =>
      sessionAuthorizationScopeFilter({
        kind: "scoped",
        rootSessionIds: Array.from({ length: 10_001 }, () => crypto.randomUUID()),
        sessionIds: [],
      }),
    ).toThrow("Session authorization scope exceeds 10000 ids per field");
  });

  test("rejects an unbounded tree-stat root set before issuing SQL", async () => {
    const rootIds = Array.from({ length: 601 }, () => crypto.randomUUID());
    await expect(
      sessionTreeStatsForSessions({} as Database, crypto.randomUUID(), rootIds),
    ).rejects.toThrow("Session tree stats projection exceeds 600 roots");
  });

  test("lists server-authoritative descendant summaries for roots and lazy child pages", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:tree-stats";
    await grantMember(workspace, subjectId);
    const root = await session({ ...workspace, message: "root" });
    const child = await session({
      ...workspace,
      message: "child",
      parentSessionId: root.id,
    });
    const grandchild = await session({
      ...workspace,
      message: "grandchild",
      parentSessionId: child.id,
    });
    await session({ ...workspace, message: "unrelated root" });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      update sessions
      set status = case
        when id = ${child.id} then 'running'
        when id = ${grandchild.id} then 'requires_action'
        else status
      end,
      updated_at = now()
      where id in (${child.id}, ${grandchild.id})`,
    );
    // The grandchild's one open requires_action turn (the database allows a
    // single current inference turn per session) entered that state ten
    // hours ago; that moment is the descendant wait the parent surfaces.
    const waitingSince = new Date(Date.now() - 10 * 3_600_000);
    waitingSince.setMilliseconds(0);
    const waitingTurnId = crypto.randomUUID();
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      insert into session_turns (
        id, account_id, workspace_id, session_id, trigger_event_id,
        temporal_workflow_id, status, position, prompt, model,
        reasoning_effort, sandbox_backend, resources, tools, metadata,
        execution_generation, updated_at
      ) values (
        ${waitingTurnId}, ${workspace.accountId}, ${workspace.workspaceId}, ${grandchild.id},
        ${crypto.randomUUID()}, ${`wf-${waitingTurnId}`}, 'requires_action',
        2, 'waiting prompt', 'test-model',
        'medium', 'none', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 1,
        ${waitingSince.toISOString()}::timestamptz
      )`,
    );

    const roots = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
    });
    expect(roots.sessions.find((row) => row.id === root.id)?.treeStats).toEqual({
      directChildren: 1,
      totalDescendants: 2,
      runningDescendants: 1,
      queuedDescendants: 0,
      waitingDescendants: 0,
      attentionDescendants: 1,
      pausedDescendants: 0,
      pausedWorkDescendants: 0,
      failedDescendants: 0,
      unreadFailedDescendants: 0,
      unreadDescendants: 0,
      activelyWorkingDescendants: 0,
      attentionSince: waitingSince.toISOString(),
      truncated: false,
    });
    expect(roots.sessions.some((row) => row.id === child.id)).toBe(false);
    // The root itself is not waiting, so its own field is null.
    expect(roots.sessions.find((row) => row.id === root.id)?.requiresActionSince).toBeNull();

    const children = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: root.id,
    });
    expect(children.sessions.map((row) => row.id)).toEqual([child.id]);
    expect(children.sessions[0]?.treeStats).toEqual({
      directChildren: 1,
      totalDescendants: 1,
      runningDescendants: 0,
      queuedDescendants: 0,
      waitingDescendants: 0,
      attentionDescendants: 1,
      pausedDescendants: 0,
      pausedWorkDescendants: 0,
      failedDescendants: 0,
      unreadFailedDescendants: 0,
      unreadDescendants: 0,
      activelyWorkingDescendants: 0,
      attentionSince: waitingSince.toISOString(),
      truncated: false,
    });

    // The waiting session's own list row carries when its turn entered
    // requires_action, and a session without such a turn reports null.
    const grandchildren = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: child.id,
    });
    expect(grandchildren.sessions[0]?.requiresActionSince).toBe(waitingSince.toISOString());
    expect(children.sessions[0]?.requiresActionSince).toBeNull();
  });

  test("counts only unacknowledged failed descendants as failure attention per viewer", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const viewer = "user:failure-viewer";
    const otherViewer = "user:other-failure-viewer";
    await grantMember(workspace, viewer);
    await grantMember(workspace, otherViewer);
    const root = await session({ ...workspace, message: "failure root" });
    const child = await session({
      ...workspace,
      message: "failed child",
      parentSessionId: root.id,
    });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set status = 'failed', updated_at = now() where id = ${child.id}`,
    );
    await appendSessionEvents(db, workspace.workspaceId, child.id, [
      { type: "turn.failed", payload: { error: "Failed child" } },
    ]);

    const before = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: viewer,
      parentSessionId: null,
      includeTotals: true,
    });
    expect(before.totals?.groups[0]).toMatchObject({ failed: 1, unread: 1 });
    expect(before.totals?.needsYouCount).toBe(0);
    expect(before.sessions.find((row) => row.id === root.id)?.treeStats).toMatchObject({
      failedDescendants: 1,
      unreadFailedDescendants: 1,
      unreadDescendants: 1,
    });

    const childForViewer = await getSessionForSubject(db, workspace.workspaceId, child.id, viewer);
    await setSessionAttention(db, {
      workspaceId: workspace.workspaceId,
      subjectId: viewer,
      sessionId: child.id,
      unread: false,
      acknowledgedThroughSequence: childForViewer!.lastSequence,
      expectedVersion: childForViewer!.attentionVersion,
    });

    const after = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: viewer,
      parentSessionId: null,
      includeTotals: true,
    });
    expect(after.totals?.groups[0]).toMatchObject({ failed: 0, unread: 0 });
    expect(after.sessions.find((row) => row.id === root.id)?.treeStats).toMatchObject({
      failedDescendants: 1,
      unreadFailedDescendants: 0,
      unreadDescendants: 0,
    });
    const other = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: otherViewer,
      parentSessionId: null,
      includeTotals: true,
    });
    expect(other.totals?.groups[0]).toMatchObject({ failed: 1, unread: 1 });
    expect(other.sessions.find((row) => row.id === root.id)?.treeStats).toMatchObject({
      failedDescendants: 1,
      unreadFailedDescendants: 1,
      unreadDescendants: 1,
    });
  });

  test("counts effective pauses and excludes paused descendants from active totals", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:pause-metadata";
    await grantMember(workspace, subjectId);
    const readTotals = async () =>
      (
        await listSessionEntriesForSubject(db, workspace.workspaceId, {
          subjectId,
          parentSessionId: null,
          includeTotals: true,
        })
      ).totals?.groups[0];
    const root = await session({ ...workspace, message: "effective pause root" });
    const pausedChild = await session({
      ...workspace,
      message: "directly paused queued child",
      parentSessionId: root.id,
    });
    const inheritedGrandchild = await session({
      ...workspace,
      message: "inherited paused running grandchild",
      parentSessionId: pausedChild.id,
    });
    const resumedGreatGrandchild = await session({
      ...workspace,
      message: "resumed queued great-grandchild",
      parentSessionId: inheritedGrandchild.id,
    });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
        update sessions
        set
          status = case
            when id = ${root.id} then 'queued'
            when id = ${pausedChild.id} then 'queued'
            when id = ${inheritedGrandchild.id} then 'running'
            when id = ${resumedGreatGrandchild.id} then 'queued'
            else status
          end,
          direct_control_state = case
            when id = ${pausedChild.id} then 'paused'
            else direct_control_state
          end,
          direct_pause_revision = case
            when id = ${pausedChild.id} then 10
            else direct_pause_revision
          end,
          subtree_run_override_revision = case
            when id = ${resumedGreatGrandchild.id} then 11
            else subtree_run_override_revision
          end,
          control_version = case
            when id = ${pausedChild.id} then 10
            when id = ${resumedGreatGrandchild.id} then 11
            else control_version
          end,
          updated_at = now()
        where id in (
          ${root.id},
          ${pausedChild.id},
          ${inheritedGrandchild.id},
          ${resumedGreatGrandchild.id}
        )
      `,
    );

    const directPauseStats = await withWorkspaceRls(db, workspace.workspaceId, (scoped) =>
      sessionTreeStatsForSessions(scoped, workspace.workspaceId, [root.id]),
    );
    expect(directPauseStats.get(root.id)).toMatchObject({
      totalDescendants: 3,
      runningDescendants: 0,
      queuedDescendants: 1,
      waitingDescendants: 0,
      pausedDescendants: 2,
    });

    expect(await readTotals()).toMatchObject({ total: 4, active: 0, queued: 2 });
    await admin`
      update workspace_inference_controls
      set revision = 20, workspace_state = 'paused', workspace_pause_revision = 20
      where workspace_id = ${workspace.workspaceId}`;
    const workspacePauseStats = await withWorkspaceRls(db, workspace.workspaceId, (scoped) =>
      sessionTreeStatsForSessions(scoped, workspace.workspaceId, [root.id]),
    );
    expect(workspacePauseStats.get(root.id)).toMatchObject({
      totalDescendants: 3,
      runningDescendants: 0,
      queuedDescendants: 0,
      waitingDescendants: 0,
      pausedDescendants: 3,
    });

    expect(await readTotals()).toMatchObject({ total: 4, active: 0, queued: 0 });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
        update sessions
        set subtree_run_override_revision = 21, control_version = 21, updated_at = now()
        where id = ${resumedGreatGrandchild.id}
      `,
    );
    const resumedStats = await withWorkspaceRls(db, workspace.workspaceId, (scoped) =>
      sessionTreeStatsForSessions(scoped, workspace.workspaceId, [root.id]),
    );
    expect(await readTotals()).toMatchObject({ total: 4, active: 0, queued: 1 });
    expect(resumedStats.get(root.id)).toMatchObject({
      totalDescendants: 3,
      runningDescendants: 0,
      queuedDescendants: 1,
      waitingDescendants: 0,
      pausedDescendants: 2,
    });
  });

  test("counts paused work and applies an ancestor's pause to a sub-chat's stats", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const root = await session({ ...workspace, message: "manager" });
    const pausedChild = await session({
      ...workspace,
      message: "paused queued child",
      parentSessionId: root.id,
    });
    const finished = await session({
      ...workspace,
      message: "paused finished child",
      parentSessionId: pausedChild.id,
    });
    const worker = await session({
      ...workspace,
      message: "worker held by its parent's pause",
      parentSessionId: pausedChild.id,
    });
    const leaf = await session({
      ...workspace,
      message: "leaf held by its grandparent's pause",
      parentSessionId: worker.id,
    });
    const setControls = (assignments: SQL) =>
      executeSessionActivity(
        workspace.workspaceId,
        sql`
          update sessions
          set ${assignments}, updated_at = now()
          where id in (${root.id}, ${pausedChild.id}, ${finished.id}, ${worker.id}, ${leaf.id})
        `,
      );
    await setControls(sql`
      status = case
        when id = ${pausedChild.id} then 'queued'
        when id = ${worker.id} then 'running'
        when id = ${leaf.id} then 'queued'
        else 'idle'
      end,
      direct_control_state = case when id = ${pausedChild.id} then 'paused' else direct_control_state end,
      direct_pause_revision = case when id = ${pausedChild.id} then 10 else direct_pause_revision end,
      control_version = case when id = ${pausedChild.id} then 10 else control_version end
    `);
    // The finished child sleeps on an input wait: a pause holds no work there.
    const sleepingTurnId = crypto.randomUUID();
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      insert into session_turns (
        id, account_id, workspace_id, session_id, trigger_event_id,
        temporal_workflow_id, status, position, prompt, model,
        reasoning_effort, sandbox_backend, resources, tools, metadata,
        execution_generation
      ) values (
        ${sleepingTurnId}, ${workspace.accountId}, ${workspace.workspaceId}, ${finished.id},
        ${crypto.randomUUID()}, ${`wf-${sleepingTurnId}`}, 'completed',
        2, 'sleeping prompt', 'test-model',
        'medium', 'none', '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, 1
      )`,
    );
    await setControls(sql`
      input_wait_turn_id = case when id = ${finished.id} then ${sleepingTurnId}::uuid else input_wait_turn_id end,
      input_wait_until = case when id = ${finished.id} then now() + interval '1 hour' else input_wait_until end,
      input_wait_reason = case when id = ${finished.id} then 'sleep' else input_wait_reason end,
      input_wait_set_at = case when id = ${finished.id} then now() else input_wait_set_at end
    `);
    const stats = (rootId: string) =>
      withWorkspaceRls(db, workspace.workspaceId, (scoped) =>
        sessionTreeStatsForSessions(scoped, workspace.workspaceId, [rootId]),
      ).then((byRoot) => byRoot.get(rootId));

    // The finished child is paused but has no work for Resume to continue;
    // its input wait is not work either.
    expect(await stats(root.id)).toMatchObject({
      totalDescendants: 4,
      runningDescendants: 0,
      queuedDescendants: 0,
      pausedDescendants: 4,
      pausedWorkDescendants: 3,
    });
    // A sub-chat's own stats inherit the pause of its parent.
    expect(await stats(worker.id)).toMatchObject({
      totalDescendants: 1,
      queuedDescendants: 0,
      pausedDescendants: 1,
      pausedWorkDescendants: 1,
    });

    // Resuming the worker's subtree defeats the older pause above it.
    await setControls(sql`
      subtree_run_override_revision = case when id = ${worker.id} then 11 else subtree_run_override_revision end,
      control_version = case when id = ${worker.id} then 11 else control_version end
    `);
    expect(await stats(worker.id)).toMatchObject({
      queuedDescendants: 1,
      pausedDescendants: 0,
      pausedWorkDescendants: 0,
    });
    expect(await stats(root.id)).toMatchObject({
      runningDescendants: 1,
      queuedDescendants: 1,
      pausedDescendants: 2,
      pausedWorkDescendants: 1,
    });

    // A workspace pause reaches the sub-chat unless a newer resume sits above it.
    await admin`
      update workspace_inference_controls
      set revision = 20, workspace_state = 'paused', workspace_pause_revision = 20
      where workspace_id = ${workspace.workspaceId}`;
    expect(await stats(worker.id)).toMatchObject({ queuedDescendants: 0, pausedDescendants: 1 });
    await setControls(sql`
      subtree_run_override_revision = case when id = ${pausedChild.id} then 25 else subtree_run_override_revision end,
      control_version = case when id = ${pausedChild.id} then 25 else control_version end
    `);
    expect(await stats(worker.id)).toMatchObject({ queuedDescendants: 1, pausedDescendants: 0 });
  });

  test("a sub-chat an admission block holds is Stuck, not needs-you, and paused work under Pause", async () => {
    const { workspace, subjectId } = await siteViewerWorkspace();
    const root = await session({ ...workspace, message: "manager" });
    const blocked = await session({
      ...workspace,
      message: "use my personal key",
      parentSessionId: root.id,
    });
    const block = JSON.stringify({
      reason: "personal_resource_grant_required",
      sqlState: null,
      retryPolicy: "explicit_recheck",
      blockedAt: new Date().toISOString(),
      attemptId: crypto.randomUUID(),
      fence: { lastSequence: 1, controlVersion: 1 },
      previousStatus: "queued",
    });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set status = 'requires_action', admission_block = ${block}::jsonb,
        updated_at = now() where id = ${blocked.id}`,
    );
    const stats = () =>
      withWorkspaceRls(db, workspace.workspaceId, (scoped) =>
        sessionTreeStatsForSessions(scoped, workspace.workspaceId, [root.id]),
      ).then((byRoot) => byRoot.get(root.id));
    const needsYou = async () => {
      const page = await listSessionEntriesForSubject(db, workspace.workspaceId, {
        subjectId,
        parentSessionId: null,
        includeTotals: true,
        includePinned: false,
        needsYouOnly: true,
        limit: 10,
      });
      return {
        ids: page.sessions.map((row) => row.id),
        count: page.totals?.needsYouCount,
        attention: page.totals?.groups.reduce((sum, group) => sum + group.attention, 0),
      };
    };

    // The client reads it as Stuck with its own Retry (awaitsPerson).
    expect(await stats()).toMatchObject({ attentionDescendants: 0, pausedWorkDescendants: 0 });
    // So the Needs you filter and its totals leave it out too.
    expect(await needsYou()).toEqual({ ids: [], count: 0, attention: 0 });

    // Under its parent's Pause it is held work, as sessionActivity() reads it.
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set direct_control_state = 'paused', direct_pause_revision = 10,
        control_version = 10, updated_at = now() where id = ${root.id}`,
    );
    expect(await stats()).toMatchObject({
      attentionDescendants: 0,
      pausedDescendants: 1,
      pausedWorkDescendants: 1,
    });
    expect(await needsYou()).toEqual({ ids: [], count: 0, attention: 0 });

    // Without the block, the same open question needs the person.
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set admission_block = null, updated_at = now() where id = ${blocked.id}`,
    );
    expect(await stats()).toMatchObject({ attentionDescendants: 1, pausedWorkDescendants: 0 });
    expect(await needsYou()).toEqual({ ids: [root.id], count: 1, attention: 1 });
  });

  test("bounds deep, wide, and overlapping descendant summaries with explicit lower bounds", async () => {
    if (!available) return;
    const workspace = await freshWorkspace({ maxNestedAgentDepth: 64 });
    const subjectId = "user:bounded-tree-stats";
    await grantMember(workspace, subjectId);
    const deepRoot = await session({ ...workspace, message: "deep root" });
    const wideRoot = await session({ ...workspace, message: "wide root" });

    const deepIds = Array.from({ length: 40 }, () => crypto.randomUUID());
    const deepRows = deepIds.map((id, index) => ({
      id,
      parentId: index === 0 ? deepRoot.id : deepIds[index - 1]!,
      message: `deep-${index + 1}`,
    }));
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      insert into sessions (
        id, account_id, workspace_id, status, initial_message, model,
        reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id,
        parent_session_id, temporal_workflow_id,
        tool_policy
      )
      select
        node.id, ${workspace.accountId}, ${workspace.workspaceId}, 'running', node.message,
        'test-model', 'medium', 'standard', 'none', node.id, node."parentId",
        'tree-deep-' || node.id::text,
        jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', node."parentId")
      from jsonb_to_recordset(${JSON.stringify(deepRows)}::jsonb)
        as node(id uuid, "parentId" uuid, message text)`,
    );

    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      with nodes as (
        select gen_random_uuid() as id, ordinal
        from generate_series(1, 1005) as ordinal
      )
      insert into sessions (
        id, account_id, workspace_id, status, initial_message, model,
        reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id,
        parent_session_id, temporal_workflow_id,
        tool_policy
      )
      select
        id, ${workspace.accountId}, ${workspace.workspaceId}, 'idle',
        'wide-' || ordinal::text, 'test-model', 'medium', 'standard', 'none', id, ${wideRoot.id},
        'tree-wide-' || id::text,
        jsonb_build_object(
          'mode', 'explicit',
          'inheritedFromSessionId', ${wideRoot.id}::uuid
        )
      from nodes`,
    );

    for (const sessionId of [deepRoot.id, deepIds[0]!, wideRoot.id]) {
      await setSessionPin(db, {
        workspaceId: workspace.workspaceId,
        subjectId,
        sessionId,
        pinned: true,
      });
    }

    const page = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
    });
    const stats = new Map(page.pinned.map((row) => [row.id, row.treeStats]));

    expect(stats.get(deepRoot.id)).toEqual({
      directChildren: 1,
      totalDescendants: 32,
      runningDescendants: 32,
      queuedDescendants: 0,
      waitingDescendants: 0,
      attentionDescendants: 0,
      pausedDescendants: 0,
      pausedWorkDescendants: 0,
      failedDescendants: 0,
      unreadFailedDescendants: 0,
      unreadDescendants: 0,
      activelyWorkingDescendants: 0,
      attentionSince: null,
      truncated: true,
    });
    expect(stats.get(deepIds[0]!)).toEqual({
      directChildren: 1,
      totalDescendants: 32,
      runningDescendants: 32,
      queuedDescendants: 0,
      waitingDescendants: 0,
      attentionDescendants: 0,
      pausedDescendants: 0,
      pausedWorkDescendants: 0,
      failedDescendants: 0,
      unreadFailedDescendants: 0,
      unreadDescendants: 0,
      activelyWorkingDescendants: 0,
      attentionSince: null,
      truncated: true,
    });
    expect(stats.get(wideRoot.id)).toEqual({
      directChildren: 1_000,
      totalDescendants: 1_000,
      runningDescendants: 0,
      queuedDescendants: 0,
      waitingDescendants: 0,
      attentionDescendants: 0,
      pausedDescendants: 0,
      pausedWorkDescendants: 0,
      failedDescendants: 0,
      unreadFailedDescendants: 0,
      unreadDescendants: 0,
      activelyWorkingDescendants: 0,
      attentionSince: null,
      truncated: true,
    });
  }, 180_000);

  test("bounds pinned roots before descendant projection and makes omission explicit", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:bounded-pinned-roots";
    const marker = `bounded-pinned-root-${crypto.randomUUID()}`;
    await grantMember(workspace, subjectId);
    await withWorkspaceSubjectSessionActivityRls(
      db,
      workspace.workspaceId,
      subjectId,
      async (scoped) => {
        await scoped.execute(sql`
          with nodes as (
            select gen_random_uuid() as id, ordinal
            from generate_series(1, 105) as ordinal
          )
          insert into sessions (
            id, account_id, workspace_id, status, initial_message, model,
            reasoning_effort, latency_mode, sandbox_backend, sandbox_group_id,
            temporal_workflow_id, tool_policy
          )
          select
            id, ${workspace.accountId}, ${workspace.workspaceId}, 'idle',
            'pinned-root-' || ordinal::text, 'test-model', 'medium', 'standard', 'none', id,
            ${marker} || '-' || ordinal::text,
            jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null)
          from nodes`);
        await scoped.execute(sql`
          insert into session_pins (
            account_id, workspace_id, subject_id, session_id, pinned, pinned_at
          )
          select
            ${workspace.accountId}, ${workspace.workspaceId}, ${subjectId}, id, true, now()
          from sessions
          where account_id = ${workspace.accountId}
            and workspace_id = ${workspace.workspaceId}
            and temporal_workflow_id like ${`${marker}-%`}`);
      },
    );

    const page = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
    });
    expect(page.pinned).toHaveLength(100);
    expect(page.pinnedTruncated).toBe(true);
    expect(page.sessions).toEqual([]);
    expect(new Set(page.pinned.map((row) => row.id)).size).toBe(100);
  }, 60_000);

  test("does not double-count cyclic legacy parent graphs", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = `user:cycle-totals-${crypto.randomUUID()}`;
    await grantMember(workspace, subjectId);
    const root = await session({ ...workspace, message: "cycle root" });
    const child = await session({
      ...workspace,
      message: "cycle child",
      parentSessionId: root.id,
    });
    const grandchild = await session({
      ...workspace,
      message: "cycle grandchild",
      parentSessionId: child.id,
    });
    // Creation reserves idle shells (#4330); these legacy sessions had queued work.
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set status = 'queued' where id in (${root.id}, ${child.id}, ${grandchild.id})`,
    );
    // This is a legacy graph from before 0114 made lineage snapshots immutable.
    // Model that historical write only inside one admin transaction; the named
    // production trigger is re-enabled before the transaction can commit.
    await admin.begin(async (transaction) => {
      await transaction.unsafe(
        'alter table "sessions" disable trigger "session_depth_snapshot_immutable"',
      );
      try {
        await transaction`update sessions set parent_session_id = ${grandchild.id} where id = ${root.id}`;
      } finally {
        await transaction.unsafe(
          'alter table "sessions" enable trigger "session_depth_snapshot_immutable"',
        );
      }
    });
    const stats = await withWorkspaceRls(db, workspace.workspaceId, async (scoped) =>
      sessionTreeStatsForSessions(scoped, workspace.workspaceId, [root.id]),
    );
    expect(stats.get(root.id)).toEqual({
      directChildren: 1,
      totalDescendants: 2,
      runningDescendants: 0,
      queuedDescendants: 2,
      waitingDescendants: 0,
      attentionDescendants: 0,
      pausedDescendants: 0,
      pausedWorkDescendants: 0,
      failedDescendants: 0,
      unreadFailedDescendants: 0,
      unreadDescendants: 0,
      activelyWorkingDescendants: 0,
      attentionSince: null,
      truncated: true,
    });
    const page = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      includePinned: false,
      includeTotals: true,
    });
    expect(page.sessions).toEqual([]);
    expect(page.totals).toEqual({ needsYouCount: 0, groups: [] });
  }, 60_000);

  test("reaps expired list snapshots outside request transactions", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    await grantMember(workspace, "user:reaper");
    const [snapshot] = await admin<{ id: string }[]>`
      insert into session_list_snapshots (
        account_id, workspace_id, subject_id, parent_session_filter,
        ordinary_session_ids, expires_at
      ) values (
        ${workspace.accountId}, ${workspace.workspaceId}, 'user:reaper', 'all',
        '{}'::uuid[], now() - interval '1 second'
      ) returning id`;
    expect(snapshot).toBeDefined();

    expect(await reapExpiredSessionListSnapshots(db, 5000)).toBeGreaterThanOrEqual(1);
    const [remaining] = await admin<{ present: boolean }[]>`
      select exists(select 1 from session_list_snapshots where id = ${snapshot!.id}) as present`;
    expect(remaining?.present).toBe(false);
  });

  test("runs as the non-superuser app role with FORCE RLS enabled", async () => {
    if (!available) return;
    const [role] = await admin<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      select rolsuper, rolbypassrls from pg_roles where rolname = 'opengeni_app'`;
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
    const [table] = await admin<{ relrowsecurity: boolean; relforcerowsecurity: boolean }[]>`
      select relrowsecurity, relforcerowsecurity
      from pg_class
      where oid = 'session_pins'::regclass`;
    expect(table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const [snapshotTable] = await admin<
      { relrowsecurity: boolean; relforcerowsecurity: boolean }[]
    >`
      select relrowsecurity, relforcerowsecurity
      from pg_class
      where oid = 'session_list_snapshots'::regclass`;
    expect(snapshotTable).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const isolation = await withWorkspaceSubjectRls(
      db,
      (await freshWorkspace()).workspaceId,
      "user:isolation-check",
      async (scoped) =>
        await scoped.execute<{ transaction_isolation: string }>(sql`show transaction_isolation`),
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    expect(isolation).toEqual([{ transaction_isolation: "repeatable read" }]);
  });

  test("is idempotent, monotonic across unpin/re-pin, and rejects stale versions", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const target = await session({ ...workspace, message: "pin target" });
    const subject = "user:one";
    await grantMember(workspace, subject);
    const beforeUpdatedAt = target.updatedAt;

    const absentUnpin = await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      pinned: false,
      expectedVersion: 0,
    });
    expect(absentUnpin).toMatchObject({ pinned: false, pinnedAt: null, pinVersion: 0 });
    const [absentCount] = await admin<{ count: number }[]>`
      select count(*)::int as count from session_pins
      where workspace_id = ${workspace.workspaceId}
        and subject_id = ${subject}
        and session_id = ${target.id}`;
    expect(absentCount?.count).toBe(0);

    const first = await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      pinned: true,
    });
    expect(first).toMatchObject({ pinned: true, pinVersion: 1 });
    const staleRetry = await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      pinned: true,
      expectedVersion: 0,
    });
    expect(staleRetry).toMatchObject({ pinned: true, pinVersion: 1 });
    const retry = await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      pinned: true,
      expectedVersion: 1,
    });
    expect(retry).toMatchObject({ pinned: true, pinVersion: 1 });

    const unpinned = await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      pinned: false,
      expectedVersion: 1,
    });
    expect(unpinned).toMatchObject({ pinned: false, pinnedAt: null, pinVersion: 2 });
    const staleUnpinRetry = await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      pinned: false,
      expectedVersion: 1,
    });
    expect(staleUnpinRetry).toMatchObject({ pinned: false, pinnedAt: null, pinVersion: 2 });
    const pageAfterUnpin = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: subject,
    });
    const ordinaryProjection = pageAfterUnpin.sessions.find((row) => row.id === target.id);
    expect(ordinaryProjection).toMatchObject({
      pinned: false,
      pinnedAt: null,
      pinVersion: 2,
    });
    const repinned = await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      pinned: true,
      expectedVersion: ordinaryProjection?.pinVersion,
    });
    expect(repinned).toMatchObject({ pinned: true, pinVersion: 3 });

    await expect(
      setSessionPin(db, {
        workspaceId: workspace.workspaceId,
        subjectId: subject,
        sessionId: target.id,
        pinned: false,
        expectedVersion: 1,
      }),
    ).rejects.toMatchObject({
      name: "SessionPinVersionConflictError",
      current: { pinned: true, pinnedAt: repinned?.pinnedAt ?? null, pinVersion: 3 },
    } satisfies Partial<SessionPinVersionConflictError>);

    const unchanged = await getSessionForSubject(db, workspace.workspaceId, target.id, subject);
    expect(unchanged?.updatedAt).toBe(beforeUpdatedAt);
  }, 60_000);

  test("serializes concurrent same-state retries to one monotonic revision", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    await grantMember(workspace, "user:race");
    const target = await session({ ...workspace, message: "concurrent target" });
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        setSessionPin(db, {
          workspaceId: workspace.workspaceId,
          subjectId: "user:race",
          sessionId: target.id,
          pinned: true,
          expectedVersion: 0,
        }),
      ),
    );
    expect(results.every((result) => result?.pinned && result.pinVersion === 1)).toBe(true);
    const [row] = await admin<{ count: number; version: number }[]>`
      select count(*)::int as count, max(version)::int as version
      from session_pins
      where workspace_id = ${workspace.workspaceId}
        and subject_id = 'user:race'
        and session_id = ${target.id}`;
    expect(row).toEqual({ count: 1, version: 1 });
  }, 60_000);

  test("isolates member pins, uses stable order, filters pins, and never duplicates normal pages", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    await grantMember(workspace, "user:one");
    await grantMember(workspace, "user:two");
    const older = await session({ ...workspace, message: "ordinary older" });
    const pinnedFirst = await session({ ...workspace, message: "find pinned first" });
    const pinnedSecond = await session({ ...workspace, message: "find pinned second" });
    const newer = await session({ ...workspace, message: "ordinary newer" });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
        update sessions
        set updated_at = case id
          when ${older.id} then now() - interval '4 minutes'
          when ${pinnedFirst.id} then now() - interval '3 minutes'
          when ${pinnedSecond.id} then now() - interval '2 minutes'
          when ${newer.id} then now() - interval '1 minute'
          else updated_at
        end
        where id in (${older.id}, ${pinnedFirst.id}, ${pinnedSecond.id}, ${newer.id})
      `,
    );

    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: "user:one",
      sessionId: pinnedFirst.id,
      pinned: true,
    });
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: "user:one",
      sessionId: pinnedSecond.id,
      pinned: true,
    });
    await admin`
      update session_pins set pinned_at = now() - interval '2 minutes'
      where workspace_id = ${workspace.workspaceId} and subject_id = 'user:one' and session_id = ${pinnedFirst.id}`;
    await admin`
      update session_pins set pinned_at = now() - interval '1 minute'
      where workspace_id = ${workspace.workspaceId} and subject_id = 'user:one' and session_id = ${pinnedSecond.id}`;

    const firstPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: "user:one",
      limit: 1,
    });
    expect(firstPage.pinned.map((row) => row.id)).toEqual([pinnedSecond.id, pinnedFirst.id]);
    expect(firstPage.sessions.map((row) => row.id)).toEqual([newer.id]);
    expect(firstPage.nextCursor).toBeTruthy();
    expect(new Set([...firstPage.pinned, ...firstPage.sessions].map((row) => row.id)).size).toBe(3);

    const decoded = decodeSessionListCursor(firstPage.nextCursor!);
    expect(decoded).not.toBeNull();
    const secondPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: "user:one",
      limit: 1,
      cursor: decoded!,
    });
    expect(secondPage.sessions.map((row) => row.id)).toEqual([older.id]);
    expect(secondPage.sessions.map((row) => row.id)).not.toContain(pinnedFirst.id);
    expect(secondPage.pinned.map((row) => row.id)).toEqual([pinnedSecond.id, pinnedFirst.id]);
    expect(decodeSessionListCursor("not-a-cursor")).toBeNull();
    expect(
      decodeSessionListCursor(
        Buffer.from(
          JSON.stringify({ updatedAt: new Date().toISOString(), id: "not-a-uuid" }),
        ).toString("base64url"),
      ),
    ).toBeNull();

    const filtered = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: "user:one",
      search: "pinned second",
    });
    expect(filtered.pinned.map((row) => row.id)).toEqual([pinnedSecond.id]);
    expect(filtered.sessions).toEqual([]);

    const otherMember = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: "user:two",
    });
    expect(otherMember.pinned).toEqual([]);
    expect(otherMember.sessions.map((row) => row.id)).toContain(pinnedSecond.id);

    const sameWorkspaceOtherSubject = await withWorkspaceSubjectRls(
      db,
      workspace.workspaceId,
      "user:two",
      async (scoped) =>
        await scoped.execute(sql`
          select id from session_pins where subject_id = 'user:one'
          union all
          select id from session_list_snapshots where subject_id = 'user:one'`),
    );
    expect(sameWorkspaceOtherSubject).toEqual([]);
  }, 60_000);

  test("returns a complete pins-only projection without scanning or snapshotting ordinary rows", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:pins-only";
    await grantMember(workspace, subjectId);
    const pinned = await session({ ...workspace, message: "pins-only target" });
    await session({ ...workspace, message: "pins-only ordinary first" });
    await session({ ...workspace, message: "pins-only ordinary second" });
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: pinned.id,
      pinned: true,
    });

    const page = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
      pinsOnly: true,
    });
    expect(page.pinned.map((row) => row.id)).toEqual([pinned.id]);
    expect(page.sessions).toEqual([]);
    expect(page.nextCursor).toBeNull();
    const [count] = await admin<{ count: number }[]>`
      select count(*)::int as count
      from session_list_snapshots
      where workspace_id = ${workspace.workspaceId}
        and subject_id = ${subjectId}`;
    expect(count?.count).toBe(0);
  }, 60_000);

  test("an archived chat cannot be pinned, and archiving hides its pin", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:pin-archived";
    await grantMember(workspace, subjectId);
    const pinnedFirst = await session({ ...workspace, message: "pinned then archived" });
    const target = await session({ ...workspace, message: "archived then pinned" });
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: pinnedFirst.id,
      pinned: true,
    });
    await archiveChat({ ...workspace, subjectId, sessionId: pinnedFirst.id, archived: true });
    await archiveChat({ ...workspace, subjectId, sessionId: target.id, archived: true });

    // Opened from search and pinned from the chat header.
    await expect(
      setSessionPin(db, {
        workspaceId: workspace.workspaceId,
        subjectId,
        sessionId: target.id,
        pinned: true,
      }),
    ).rejects.toBeInstanceOf(SessionArchivedPinError);
    const page = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      pinsOnly: true,
    });
    expect(page.pinned).toEqual([]);

    // Undo within the window brings the pin back as it was.
    expect(
      await archiveChat({ ...workspace, subjectId, sessionId: pinnedFirst.id, archived: false }),
    ).toBe(true);
    const restored = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      pinsOnly: true,
    });
    expect(restored.pinned.map((row) => row.id)).toEqual([pinnedFirst.id]);
  }, 60_000);

  test("ordinary-only pages skip pin hydration without changing pin exclusion or cursors", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:ordinary-page";
    await grantMember(workspace, subjectId);
    const first = await session({ ...workspace, message: "ordinary first" });
    const second = await session({ ...workspace, message: "ordinary second" });
    const pinned = await session({ ...workspace, message: "pinned shortcut" });
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: pinned.id,
      pinned: true,
    });
    const baseline = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
    });
    const page = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
      includePinned: false,
    });
    expect(baseline.pinned.map((row) => row.id)).toEqual([pinned.id]);
    expect(page.pinned).toEqual([]);
    expect(page.pinnedTruncated).toBe(false);
    expect(page.sessions.map((row) => row.id)).toEqual(baseline.sessions.map((row) => row.id));
    expect(page.sessions[0]!.id).toBe(second.id);
    const cursor = decodeSessionListCursor(page.nextCursor!);
    expect(cursor).not.toBeNull();
    const next = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
      includePinned: false,
      cursor: cursor!,
    });
    expect(next.pinned).toEqual([]);
    expect(next.sessions.map((row) => row.id)).toEqual([first.id]);
    expect(next.nextCursor).toBeNull();
  }, 60_000);

  test("Site origin filters before pagination, survives project moves and binds cursors", async () => {
    if (!available) return;
    const { workspace, subjectId } = await siteViewerWorkspace();
    const siteId = crypto.randomUUID();
    const otherSiteId = crypto.randomUUID();
    const metadata = { _opengeniSiteOrigin: { siteId, title: "Analytics" } };
    const siteSession = (message: string) =>
      session({
        ...workspace,
        message,
        metadata,
        privateOwnerSubjectId: subjectId,
        createdBy: { kind: "subject", subjectId },
      });
    const a = await siteSession("Site A");
    const b = await siteSession("Site B");
    await session({ ...workspace, message: "Newest unrelated" });
    const project = await createChannel(db, { ...workspace, name: "Explicit project" });
    await withSessionRlsActorContext({ subjectId }, () =>
      setSessionChannel(db, {
        workspaceId: workspace.workspaceId,
        sessionId: a.id,
        channelId: project.id,
      }),
    );
    const page = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      originSiteId: siteId,
      limit: 1,
    });
    expect(page.sessions).toHaveLength(1);
    expect(page.sessions[0]!.metadata._opengeniSiteOrigin).toEqual(metadata._opengeniSiteOrigin);
    expect(page.nextCursor).not.toBeNull();
    const cursor = decodeSessionListCursor(page.nextCursor!)!;
    const next = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      originSiteId: siteId,
      limit: 1,
      cursor,
    });
    expect([...page.sessions, ...next.sessions].map((s) => s.id).sort()).toEqual(
      [a.id, b.id].sort(),
    );
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        originSiteId: otherSiteId,
        limit: 1,
        cursor,
      }),
    ).rejects.toBeInstanceOf(SessionListCursorError);
    const filed = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      originSiteId: siteId,
      channelId: project.id,
    });
    expect(filed.sessions.map((s) => s.id)).toEqual([a.id]);
    const discovery = await listSessionDiscoverySummaries(db, workspace.workspaceId, {
      subjectId,
      originSiteId: siteId,
      limit: 1,
    });
    expect(discovery.sessions).toHaveLength(1);
    expect([a.id, b.id]).toContain(discovery.sessions[0]!.id);
    expect(discovery.nextCursor).not.toBeNull();
    await expect(
      listSessionDiscoverySummaries(db, workspace.workspaceId, {
        subjectId,
        originSiteId: otherSiteId,
        limit: 1,
        cursor: discovery.nextCursor!,
      }),
    ).rejects.toThrow("cursor app filter does not match");
    await expect(
      listSessionDiscoverySummaries(db, workspace.workspaceId, {
        subjectId,
        limit: 1,
        cursor: discovery.nextCursor!,
      }),
    ).rejects.toThrow("cursor app filter does not match");
    const remaining = await listSessionDiscoverySummaries(db, workspace.workspaceId, {
      subjectId,
      originSiteId: siteId,
      limit: 1,
      cursor: discovery.nextCursor!,
    });
    expect([...discovery.sessions, ...remaining.sessions].map((s) => s.id).sort()).toEqual(
      [a.id, b.id].sort(),
    );
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId: "user:not-a-member",
        originSiteId: siteId,
      }),
    ).rejects.toBeInstanceOf(SessionListAccessError);
  }, 60_000);

  test("groups Site conversations into complete, private-safe Site rows", async () => {
    if (!available) return;
    const { workspace, subjectId } = await siteViewerWorkspace();
    const other = `user:site-rows-other-${crypto.randomUUID()}`;
    // A second organization member who can own private conversations here.
    const [otherHome] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${workspace.accountId}::uuid, 'Other personal') returning id::text as id`;
    await admin`
      insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
      values (${workspace.accountId}::uuid, ${other}, 'active', ${otherHome!.id}::uuid)`;
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId: other,
      permissions: ["workspace:read", "sessions:read", "sessions:create"],
    });
    const siteA = crypto.randomUUID();
    const siteB = crypto.randomUUID();
    const siteSession = (siteId: string, title: string, message: string, owner = subjectId) =>
      session({
        ...workspace,
        message,
        metadata: { _opengeniSiteOrigin: { siteId, title } },
        privateOwnerSubjectId: owner,
        createdBy: { kind: "subject", subjectId: owner },
      });
    const a1 = await siteSession(siteA, "Analytics", "A one");
    const a2 = await siteSession(siteA, "Analytics", "A two");
    const b1 = await siteSession(siteB, "Budget", "B one");
    const othersA = await siteSession(siteA, "Analytics", "Other viewer", other);
    const ordinary = await session({ ...workspace, message: "Ordinary" });
    const at = (id: string, minutesAgo: number) =>
      executeSessionActivity(
        workspace.workspaceId,
        sql`update sessions set updated_at = now() - make_interval(mins => ${minutesAgo})
          where id = ${id}`,
      );
    await at(ordinary.id, 30);
    await at(a1.id, 20);
    await at(a2.id, 5);
    await at(b1.id, 10);
    await at(othersA.id, 1);
    const grouped = (viewer: string, extra: Record<string, unknown> = {}) =>
      listSessionEntriesForSubject(db, workspace.workspaceId, {
        subjectId: viewer,
        parentSessionId: null,
        siteConversations: "group",
        includeTotals: true,
        includePinned: true,
        limit: 10,
        ...extra,
      });

    const page = await grouped(subjectId);
    // Rows stay ordinary; Site conversations arrive only as their Site rows.
    expect(page.sessions.map((row) => row.id)).toEqual([ordinary.id]);
    expect(page.siteConversations).toBe("group");
    // These Sites have no record this viewer can read, so each row keeps the
    // time its first conversation started: B's started last. Later messages
    // (A's at five minutes ago) do not move a row.
    expect(page.siteGroups?.map((group) => [group.siteId, group.conversations])).toEqual([
      [siteB, 1],
      [siteA, 2],
    ]);
    expect(page.siteGroups?.find((group) => group.siteId === siteA)).toMatchObject({
      title: "Analytics",
      channelId: null,
      total: 2,
      updatedAt: new Date(a1.createdAt).toISOString(),
    });
    // Project totals count the trees the Site rows stand for.
    expect(page.totals?.groups[0]?.total).toBe(4);

    // Another viewer's private Site conversation is never counted or titled.
    const theirs = await grouped(other);
    expect(theirs.siteGroups?.map((group) => [group.siteId, group.conversations])).toEqual([
      [siteA, 1],
    ]);

    // Pins and archive are personal: pinned conversations leave the count for
    // the pinned section; archived ones leave it entirely.
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: a1.id,
      pinned: true,
    });
    await archiveChat({
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: b1.id,
      archived: true,
      expectedVersion: 0,
    });
    const personal = await grouped(subjectId);
    expect(personal.pinned.map((row) => row.id)).toEqual([a1.id]);
    expect(personal.siteGroups?.map((group) => [group.siteId, group.conversations])).toEqual([
      [siteA, 1],
    ]);

    // Site rows are a complete section read with page one only.
    const firstPage = await grouped(subjectId, { limit: 1, includePinned: false });
    expect(firstPage.siteGroups).toHaveLength(1);
    expect(firstPage.nextCursor).toBeNull();

    // `include` lists them as ordinary rows and binds that to its cursor.
    const included = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      siteConversations: "include",
      includePinned: false,
      limit: 1,
    });
    expect(included.siteGroups).toBeUndefined();
    expect(included.sessions.map((row) => row.id)).toEqual([a2.id]);
    await expect(
      listSessionEntriesForSubject(db, workspace.workspaceId, {
        subjectId,
        parentSessionId: null,
        includePinned: false,
        limit: 1,
        cursor: decodeSessionListCursor(included.nextCursor!)!,
      }),
    ).rejects.toBeInstanceOf(SessionListCursorError);
    const rest = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      siteConversations: "include",
      includePinned: false,
      limit: 10,
      cursor: decodeSessionListCursor(included.nextCursor!)!,
    });
    expect(rest.sessions.map((row) => row.id)).toEqual([ordinary.id]);

    await expect(grouped(subjectId, { parentSessionId: a2.id })).rejects.toBeInstanceOf(
      SessionListCursorError,
    );
    await expect(grouped(subjectId, { pinsOnly: true })).rejects.toBeInstanceOf(
      SessionListCursorError,
    );
  }, 60_000);

  test("Site rows follow archive scope, attention, projects, titles and agent bounds", async () => {
    if (!available) return;
    const { workspace, subjectId } = await siteViewerWorkspace();
    const other = `user:site-scope-other-${crypto.randomUUID()}`;
    const project = await createChannel(db, { ...workspace, name: "Site project" });
    const siteA = crypto.randomUUID();
    const siteB = crypto.randomUUID();
    const siteSession = (siteId: string, title: string, message: string, channelId?: string) =>
      session({
        ...workspace,
        message,
        ...(channelId ? { channelId } : {}),
        metadata: { _opengeniSiteOrigin: { siteId, title } },
        privateOwnerSubjectId: subjectId,
        createdBy: { kind: "subject", subjectId },
      });
    const a1 = await siteSession(siteA, "Analytics", "A one");
    const a2 = await siteSession(siteA, "Analytics", "A two");
    const aProject = await siteSession(siteA, "Analytics", "A in project", project.id);
    const b1 = await siteSession(siteB, "Budget", "B one");
    const ordinary = await session({ ...workspace, message: "Ordinary" });
    // A readable Site shows its current title; an unreadable one its label.
    await admin`
      insert into workspace_artifacts (id, account_id, workspace_id, slug, title, created_by_subject_id)
      values (${siteA}, ${workspace.accountId}, ${workspace.workspaceId},
        ${`site-${siteA.slice(0, 8)}`}, 'Analytics live', ${subjectId})`;
    await admin`
      insert into workspace_artifacts (id, account_id, workspace_id, slug, title,
        created_by_subject_id, visibility, owner_subject_id)
      values (${siteB}, ${workspace.accountId}, ${workspace.workspaceId},
        ${`site-${siteB.slice(0, 8)}`}, 'Hidden budget', ${other}, 'user_private', ${other})`;
    const grouped = (extra: Record<string, unknown> = {}) =>
      listSessionEntriesForSubject(db, workspace.workspaceId, {
        subjectId,
        parentSessionId: null,
        siteConversations: "group",
        includePinned: false,
        limit: 10,
        ...extra,
      });
    const rows = (page: Awaited<ReturnType<typeof grouped>>) =>
      (page.siteGroups ?? [])
        .map((group) => [group.siteId, group.channelId, group.title, group.conversations])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
    const sorted = (...expected: (string | number | null)[][]) =>
      expected.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

    // One row per Site and project.
    expect(rows(await grouped())).toEqual(
      sorted(
        [siteA, null, "Analytics live", 2],
        [siteA, project.id, "Analytics live", 1],
        [siteB, null, "Budget", 1],
      ),
    );
    expect(rows(await grouped({ channelId: project.id }))).toEqual([
      [siteA, project.id, "Analytics live", 1],
    ]);

    // Needs you counts exactly the attention conversations.
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set status = 'requires_action' where id = ${a2.id}`,
    );
    const attention = await grouped({ needsYouOnly: true });
    expect(rows(attention)).toEqual([[siteA, null, "Analytics live", 1]]);
    expect(attention.siteGroups?.[0]?.attention).toBe(1);

    // Archived conversations leave Active Site rows but count under All.
    await archiveChat({
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: b1.id,
      archived: true,
      expectedVersion: 0,
    });
    expect(rows(await grouped()).some(([siteId]) => siteId === siteB)).toBe(false);
    const all = await grouped({ archiveStatus: "all" });
    expect(all.sessions.map((row) => row.id)).toEqual([ordinary.id]);
    expect(all.siteGroups?.find((group) => group.siteId === siteB)).toMatchObject({
      conversations: 1,
      total: 0,
    });
    await expect(grouped({ archiveStatus: "archived" })).rejects.toBeInstanceOf(
      SessionListCursorError,
    );

    // An agent caller keeps its own-root bound even when it asks to include.
    const agentViewer = {
      kind: "all" as const,
      agentAccessViewer: {
        callerRootSessionId: a1.id,
        agentAccess: "workspace" as const,
        scopeSubjectId: null,
      },
    };
    const agentPage = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      siteConversations: "include",
      includePinned: false,
      limit: 10,
      authorizationScope: agentViewer,
    });
    expect(new Set(agentPage.sessions.map((row) => row.id))).toEqual(new Set([ordinary.id, a1.id]));

    // Hints split Site conversations from ordinary IDs, with the same bounds.
    const candidates = [ordinary.id, a1.id, a2.id, aProject.id];
    const hints = await listVisibleSessionInvalidationHints(db, workspace.workspaceId, candidates, {
      subjectId,
    });
    expect(hints.sessionIds).toEqual([ordinary.id]);
    expect(new Set(hints.siteSessionIds)).toEqual(new Set([a1.id, a2.id, aProject.id]));
    const agentHints = await listVisibleSessionInvalidationHints(
      db,
      workspace.workspaceId,
      candidates,
      { subjectId, authorizationScope: agentViewer },
    );
    expect(new Set(agentHints.sessionIds)).toEqual(new Set([ordinary.id, a1.id]));
    expect(agentHints.siteSessionIds).toEqual([]);
  }, 60_000);

  test("lists Sites a listed chat created or this person opened, in the chat's project", async () => {
    if (!available) return;
    const { workspace, subjectId } = await siteViewerWorkspace();
    const other = `user:site-created-other-${crypto.randomUUID()}`;
    const [otherHome] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${workspace.accountId}::uuid, 'Other personal') returning id::text as id`;
    await admin`
      insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
      values (${workspace.accountId}::uuid, ${other}, 'active', ${otherHome!.id}::uuid)`;
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId: other,
      permissions: ["workspace:read", "sessions:read", "sessions:create"],
    });
    const project = await createChannel(db, { ...workspace, name: "Reports" });
    const chat = await session({ ...workspace, message: "Build a report", channelId: project.id });
    const archivedChat = await session({ ...workspace, message: "Old report" });
    const privateChat = await session({
      ...workspace,
      message: "Their report",
      privateOwnerSubjectId: other,
      createdBy: { kind: "subject", subjectId: other },
    });
    const publish = async (
      title: string,
      sourceSessionId: string | null,
      audience: { visibility: "workspace_shared" | "user_private"; owner: string | null } = {
        visibility: "workspace_shared",
        owner: null,
      },
    ) => {
      const siteId = crypto.randomUUID();
      const versionId = crypto.randomUUID();
      // The publishing turn in the source chat.
      const turnId = sourceSessionId ? crypto.randomUUID() : null;
      await admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        if (sourceSessionId)
          await tx`
            insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
              temporal_workflow_id, status, position, prompt, model, reasoning_effort,
              sandbox_backend, initiator_kind, initiator_subject_id)
            values (${turnId}, ${workspace.accountId}, ${workspace.workspaceId}, ${sourceSessionId},
              ${crypto.randomUUID()}, ${`wf-${turnId}`}, 'completed', 1000, 'Build a page',
              'test-model', 'medium', 'none', 'subject', ${subjectId})`;
        await tx`
          insert into workspace_artifacts (id, account_id, workspace_id, slug, title,
            current_version_id, created_by_subject_id, visibility, owner_subject_id)
          values (${siteId}, ${workspace.accountId}, ${workspace.workspaceId},
            ${`site-${siteId.slice(0, 8)}`}, ${title}, ${versionId}, ${subjectId},
            ${audience.visibility}, ${audience.owner})`;
        await tx`
          insert into workspace_artifact_versions (id, account_id, workspace_id, artifact_id,
            revision, content_key, content_sha256, size_bytes, operation_key, source_session_id,
            source_turn_id, source_attempt_id, source_execution_generation, created_by_subject_id)
          values (${versionId}, ${workspace.accountId}, ${workspace.workspaceId}, ${siteId}, 1,
            ${`blob-${siteId}`}, ${"a".repeat(64)}, 10, ${`op-${siteId}`}, ${sourceSessionId},
            ${turnId},
            ${sourceSessionId ? crypto.randomUUID() : null}, ${sourceSessionId ? 1 : null},
            ${subjectId})`;
      });
      return siteId;
    };
    const fromChat = await publish("Quarterly report", chat.id);
    const fromArchived = await publish("Old report site", archivedChat.id);
    const fromPrivate = await publish("Their report site", privateChat.id);
    const direct = await publish("Direct site", null);
    const theirsOnly = await publish("Their only-me site", null, {
      visibility: "user_private",
      owner: other,
    });
    // A new Site conversation is filed in the project of the Site's chat.
    const conversation = await session({
      ...workspace,
      message: "Ask the report",
      metadata: { _opengeniSiteOrigin: { siteId: fromChat, title: "Quarterly report" } },
      privateOwnerSubjectId: subjectId,
      createdBy: { kind: "subject", subjectId },
    });
    expect(conversation.channelId).toBe(project.id);
    await archiveChat({
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: archivedChat.id,
      archived: true,
      expectedVersion: 0,
    });
    const grouped = (extra: Record<string, unknown> = {}) =>
      listSessionEntriesForSubject(db, workspace.workspaceId, {
        subjectId,
        parentSessionId: null,
        siteConversations: "group",
        includePinned: false,
        limit: 10,
        ...extra,
      });
    const rows = async (extra: Record<string, unknown> = {}) =>
      ((await grouped(extra)).siteGroups ?? []).map((group) => [
        group.siteId,
        group.channelId,
        group.conversations,
      ]);

    // A chat the viewer lists places its Site in that chat's project; an
    // archived chat or another person's private chat does not list it.
    expect(await rows()).toEqual([[fromChat, project.id, 1]]);
    expect((await grouped()).sessions.map((row) => row.id)).not.toContain(conversation.id);
    expect(await rows({ archiveStatus: "all" })).toContainEqual([fromArchived, null, 0]);

    // Opening a Site lists it, but is not activity: like opening a chat, it
    // never moves the row. Its time stays its newest published version.
    await recordSiteOpened(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      viewer: { privateSubject: ownPrivateSubject(subjectId) },
      siteId: direct,
    });
    const opened = await grouped();
    expect(
      new Set(opened.siteGroups?.map((group) => `${group.siteId}:${group.channelId}`)),
    ).toEqual(new Set([`${direct}:null`, `${fromChat}:${project.id}`]));
    const [directPublish] = await admin<{ created_at: Date }[]>`
      select created_at from workspace_artifact_versions where artifact_id = ${direct}`;
    expect(opened.siteGroups?.find((group) => group.siteId === direct)).toMatchObject({
      title: "Direct site",
      conversations: 0,
      updatedAt: directPublish!.created_at.toISOString(),
    });
    await recordSiteOpened(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      viewer: { privateSubject: ownPrivateSubject(subjectId) },
      siteId: fromChat,
    });
    await recordSiteOpened(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      viewer: { privateSubject: ownPrivateSubject(subjectId) },
      siteId: direct,
    });
    expect((await grouped()).siteGroups).toEqual(opened.siteGroups);
    // Opens are personal: the other member sees neither opened row. Archive is
    // shared, so the archived chat's Site leaves their list too.
    const theirs = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId: other,
      parentSessionId: null,
      siteConversations: "group",
      includePinned: false,
      limit: 10,
    });
    expect(new Set(theirs.siteGroups?.map((group) => group.siteId))).toEqual(
      new Set([fromChat, fromPrivate]),
    );
    expect(theirs.siteGroups?.find((group) => group.siteId === fromChat)?.conversations).toBe(0);

    // Only a Site in the viewer's audience can be opened or listed.
    await expect(
      recordSiteOpened(db, {
        workspaceId: workspace.workspaceId,
        subjectId,
        viewer: { privateSubject: ownPrivateSubject(subjectId) },
        siteId: theirsOnly,
      }),
    ).rejects.toBeInstanceOf(WorkspaceArtifactNotFoundError);
    expect((await rows()).map(([siteId]) => siteId)).not.toContain(fromPrivate);

    // Needs you lists only Sites with conversations that need you; a project
    // filter lists the Site rows placed in it.
    expect(await rows({ needsYouOnly: true })).toEqual([]);
    expect(await rows({ channelId: project.id })).toEqual([[fromChat, project.id, 1]]);
    expect(await rows({ channelId: null })).toEqual([[direct, null, 0]]);

    // Root filters list only Sites their listed chats created or hold
    // conversations of: an opened Site follows them like any other row.
    expect((await rows({ mineOnly: true })).map(([siteId]) => siteId)).not.toContain(direct);
    expect(await rows({ search: "zzzz-no-match" })).toEqual([]);
    expect((await rows({ search: "Build a report" })).map(([siteId]) => siteId)).toEqual([
      fromChat,
    ]);

    // An archived Site keeps only rows that still have conversations.
    await admin`update workspace_artifacts set status = 'archived' where id = ${direct}`;
    expect((await rows()).map(([siteId]) => siteId)).toEqual([fromChat]);

    // Activity in the chat that made a Site never moves it, for anyone: its
    // time stays its newest published version.
    const [privatePublish] = await admin<{ created_at: Date }[]>`
      select created_at from workspace_artifact_versions where artifact_id = ${fromPrivate}`;
    const later = "2030-01-01T00:00:00.000Z";
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set updated_at = ${later} where id = ${privateChat.id}`;
    });
    const theirRow = (
      await listSessionEntriesForSubject(db, workspace.workspaceId, {
        subjectId: other,
        parentSessionId: null,
        siteConversations: "group",
        includePinned: false,
        limit: 10,
      })
    ).siteGroups?.find((group) => group.siteId === fromPrivate);
    expect(theirRow?.updatedAt).toBe(privatePublish!.created_at.toISOString());
    await recordSiteOpened(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      viewer: { privateSubject: ownPrivateSubject(subjectId) },
      siteId: fromPrivate,
    });
    expect(
      (await grouped()).siteGroups?.find((group) => group.siteId === fromPrivate)?.updatedAt,
    ).toBe(privatePublish!.created_at.toISOString());
  }, 60_000);

  test("moves a Site row to another project or Default for everyone, with its conversations", async () => {
    if (!available) return;
    const { workspace, subjectId } = await siteViewerWorkspace();
    const other = `user:site-move-other-${crypto.randomUUID()}`;
    const [otherHome] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${workspace.accountId}::uuid, 'Other personal') returning id::text as id`;
    await admin`
      insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
      values (${workspace.accountId}::uuid, ${other}, 'active', ${otherHome!.id}::uuid)`;
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId: other,
      permissions: ["workspace:read", "sessions:read", "sessions:create", "sessions:control"],
    });
    const research = await createChannel(db, { ...workspace, name: "Research" });
    const uiux = await createChannel(db, { ...workspace, name: "UI/UX" });
    const chat = await session({
      ...workspace,
      message: "Build a newsletter",
      channelId: research.id,
    });
    const publish = async (
      title: string,
      sourceSessionId: string,
      audience: { visibility: "workspace_shared" | "user_private"; owner: string | null } = {
        visibility: "workspace_shared",
        owner: null,
      },
    ) => {
      const siteId = crypto.randomUUID();
      const versionId = crypto.randomUUID();
      const turnId = crypto.randomUUID();
      await admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`
          insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
            temporal_workflow_id, status, position, prompt, model, reasoning_effort,
            sandbox_backend, initiator_kind, initiator_subject_id)
          values (${turnId}, ${workspace.accountId}, ${workspace.workspaceId}, ${sourceSessionId},
            ${crypto.randomUUID()}, ${`wf-${turnId}`}, 'completed', 1000, 'Build a page',
            'test-model', 'medium', 'none', 'subject', ${subjectId})`;
        await tx`
          insert into workspace_artifacts (id, account_id, workspace_id, slug, title,
            current_version_id, created_by_subject_id, visibility, owner_subject_id)
          values (${siteId}, ${workspace.accountId}, ${workspace.workspaceId},
            ${`site-${siteId.slice(0, 8)}`}, ${title}, ${versionId}, ${subjectId},
            ${audience.visibility}, ${audience.owner})`;
        await tx`
          insert into workspace_artifact_versions (id, account_id, workspace_id, artifact_id,
            revision, content_key, content_sha256, size_bytes, operation_key, source_session_id,
            source_turn_id, source_attempt_id, source_execution_generation, created_by_subject_id)
          values (${versionId}, ${workspace.accountId}, ${workspace.workspaceId}, ${siteId}, 1,
            ${`blob-${siteId}`}, ${"a".repeat(64)}, 10, ${`op-${siteId}`}, ${sourceSessionId},
            ${turnId}, ${crypto.randomUUID()}, 1, ${subjectId})`;
      });
      return siteId;
    };
    const newsletter = await publish("Opengeni Newsletter", chat.id);
    const theirsOnly = await publish("Their only-me site", chat.id, {
      visibility: "user_private",
      owner: other,
    });
    const ask = (asker: string, message: string) =>
      session({
        ...workspace,
        message,
        metadata: { _opengeniSiteOrigin: { siteId: newsletter, title: "Opengeni Newsletter" } },
        privateOwnerSubjectId: asker,
        createdBy: { kind: "subject", subjectId: asker },
      });
    const mine = await ask(subjectId, "Summarize this issue");
    const theirs = await ask(other, "Add a section");
    expect([mine.channelId, theirs.channelId]).toEqual([research.id, research.id]);
    const rowsFor = async (viewer: string) =>
      new Set(
        (
          (
            await listSessionEntriesForSubject(db, workspace.workspaceId, {
              subjectId: viewer,
              parentSessionId: null,
              siteConversations: "group",
              includePinned: false,
              limit: 10,
            })
          ).siteGroups ?? []
        )
          .filter((group) => group.siteId === newsletter)
          .map((group) => `${group.channelId ?? "default"}:${group.conversations}`),
      );
    expect(await rowsFor(subjectId)).toEqual(new Set([`${research.id}:1`]));
    expect(await rowsFor(other)).toEqual(new Set([`${research.id}:1`]));

    // A row stands for the conversations this person sees in that project.
    const ids = await listSiteProjectConversationIds(db, {
      ...workspace,
      subjectId,
      siteId: newsletter,
      channelId: research.id,
    });
    expect(ids).toEqual([mine.id]);
    const move = (viewer: string, from: string | null, to: string | null, sessionIds: string[]) =>
      moveSiteToProject(db, {
        workspaceId: workspace.workspaceId,
        subjectId: viewer,
        siteId: newsletter,
        fromChannelId: from,
        channelId: to,
        sessionIds,
      });

    // Moving the Site's own row moves the Site for everyone, with this
    // person's conversation; the chat that made it and the other person's
    // conversation stay where they are.
    expect(await move(subjectId, research.id, uiux.id, ids)).toEqual({
      siteMoved: true,
      movedSessionIds: [mine.id],
    });
    expect(await rowsFor(subjectId)).toEqual(new Set([`${uiux.id}:1`]));
    expect(await rowsFor(other)).toEqual(new Set([`${uiux.id}:0`, `${research.id}:1`]));
    expect(
      (await getSessionForSubject(db, workspace.workspaceId, chat.id, subjectId))?.channelId,
    ).toBe(research.id);
    // New conversations are filed with the Site, where it now is.
    const later = await ask(subjectId, "Draft the next issue");
    expect(later.channelId).toBe(uiux.id);

    // Default takes it out of every project without archiving it.
    const uiuxIds = await listSiteProjectConversationIds(db, {
      ...workspace,
      subjectId,
      siteId: newsletter,
      channelId: uiux.id,
    });
    expect(new Set(uiuxIds)).toEqual(new Set([mine.id, later.id]));
    expect((await move(subjectId, uiux.id, null, uiuxIds)).siteMoved).toBe(true);
    expect(await rowsFor(subjectId)).toEqual(new Set(["default:2"]));
    const [site] = await admin<{ status: string }[]>`
      select status from workspace_artifacts where id = ${newsletter}`;
    expect(site!.status).toBe("active");

    // A row that holds only conversations moves just those: the Site stays.
    expect(await move(other, research.id, uiux.id, [theirs.id])).toEqual({
      siteMoved: false,
      movedSessionIds: [theirs.id],
    });
    expect(await rowsFor(other)).toEqual(new Set(["default:0", `${uiux.id}:1`]));
    // Only conversations still filed in the source project, of this Site, move.
    expect(await move(other, research.id, null, [theirs.id, chat.id])).toEqual({
      siteMoved: false,
      movedSessionIds: [],
    });

    // Deleting the project a Site was moved to returns it to Default, as for chats.
    await move(subjectId, null, uiux.id, []);
    expect(await rowsFor(subjectId)).toEqual(new Set([`${uiux.id}:0`, "default:2"]));
    await deleteChannel(db, workspace.workspaceId, uiux.id);
    expect(await rowsFor(subjectId)).toEqual(new Set(["default:2"]));

    // A Site that left this person's audience still leaves their conversations
    // a row, and those move like their own chats; the Site itself stays put.
    await admin`
      update workspace_artifacts set visibility = 'user_private', owner_subject_id = ${other}
      where id = ${newsletter}`;
    expect(await rowsFor(subjectId)).toEqual(new Set(["default:2"]));
    const leftIds = await listSiteProjectConversationIds(db, {
      ...workspace,
      subjectId,
      siteId: newsletter,
      channelId: null,
    });
    expect(new Set(leftIds)).toEqual(new Set([mine.id, later.id]));
    const leftMove = await move(subjectId, null, research.id, leftIds);
    expect(leftMove.siteMoved).toBe(false);
    expect(new Set(leftMove.movedSessionIds)).toEqual(new Set([mine.id, later.id]));
    expect(await rowsFor(subjectId)).toEqual(new Set([`${research.id}:2`]));
    const [placement] = await admin<{ channelId: string | null }[]>`
      select channel_id::text as "channelId" from site_project_placements
      where site_id = ${newsletter}`;
    expect(placement!.channelId).toBeNull();
    await expect(move(subjectId, research.id, null, [])).rejects.toBeInstanceOf(
      WorkspaceArtifactNotFoundError,
    );

    // Only a Site in this person's audience, and only to an existing project.
    await expect(
      moveSiteToProject(db, {
        workspaceId: workspace.workspaceId,
        subjectId,
        siteId: theirsOnly,
        fromChannelId: research.id,
        channelId: null,
        sessionIds: [],
      }),
    ).rejects.toBeInstanceOf(WorkspaceArtifactNotFoundError);
    await expect(move(other, null, crypto.randomUUID(), [])).rejects.toBeInstanceOf(
      ChannelNotFoundError,
    );
  }, 60_000);

  test("pins and archives a Site row for this person only; opening it again restores it", async () => {
    if (!available) return;
    const { workspace, subjectId } = await siteViewerWorkspace();
    const other = `user:site-sidebar-other-${crypto.randomUUID()}`;
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId: other,
      permissions: ["workspace:read", "sessions:read", "artifacts:read"],
    });
    const chat = await session({ ...workspace, message: "Build two dashboards" });
    const publish = async (title: string) => {
      const siteId = crypto.randomUUID();
      const versionId = crypto.randomUUID();
      const turnId = crypto.randomUUID();
      await admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`
          insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
            temporal_workflow_id, status, position, prompt, model, reasoning_effort,
            sandbox_backend, initiator_kind, initiator_subject_id)
          values (${turnId}, ${workspace.accountId}, ${workspace.workspaceId}, ${chat.id},
            ${crypto.randomUUID()}, ${`wf-${turnId}`}, 'completed', 1000, 'Build a page',
            'test-model', 'medium', 'none', 'subject', ${subjectId})`;
        await tx`
          insert into workspace_artifacts (id, account_id, workspace_id, slug, title,
            current_version_id, created_by_subject_id)
          values (${siteId}, ${workspace.accountId}, ${workspace.workspaceId},
            ${`site-${siteId.slice(0, 8)}`}, ${title}, ${versionId}, ${subjectId})`;
        await tx`
          insert into workspace_artifact_versions (id, account_id, workspace_id, artifact_id,
            revision, content_key, content_sha256, size_bytes, operation_key, source_session_id,
            source_turn_id, source_attempt_id, source_execution_generation, created_by_subject_id)
          values (${versionId}, ${workspace.accountId}, ${workspace.workspaceId}, ${siteId}, 1,
            ${`blob-${siteId}`}, ${"a".repeat(64)}, 10, ${`op-${siteId}`}, ${chat.id},
            ${turnId}, ${crypto.randomUUID()}, 1, ${subjectId})`;
      });
      return siteId;
    };
    const dashboard = await publish("Usage dashboard");
    const newsletter = await publish("Newsletter");
    // A conversation of the archived Site must leave the sidebar with its row.
    const askNewsletter = await session({
      ...workspace,
      message: "Ask the newsletter",
      metadata: { _opengeniSiteOrigin: { siteId: newsletter, title: "Newsletter" } },
      privateOwnerSubjectId: subjectId,
      createdBy: { kind: "subject", subjectId },
    });
    const grouped = (viewer = subjectId) =>
      listSessionEntriesForSubject(db, workspace.workspaceId, {
        subjectId: viewer,
        parentSessionId: null,
        siteConversations: "group",
        includePinned: false,
        includeTotals: true,
        limit: 10,
      });
    const state = (siteId: string, change: { pinned?: boolean; archived?: boolean }) =>
      setSiteSidebarState(db, {
        workspaceId: workspace.workspaceId,
        subjectId,
        viewer: { privateSubject: ownPrivateSubject(subjectId) },
        siteId,
        ...change,
      });
    const before = await grouped();
    expect(new Set(before.siteGroups?.map((group) => group.siteId))).toEqual(
      new Set([dashboard, newsletter]),
    );
    // Unpinned rows keep their original shape.
    expect(before.siteGroups?.every((group) => !("pinned" in group))).toBe(true);
    const totalBefore = before.totals?.groups.reduce((sum, group) => sum + group.total, 0) ?? 0;

    const pinned = await state(dashboard, { pinned: true });
    expect(pinned).toMatchObject({ siteId: dashboard, pinned: true, archived: false });
    expect(pinned.pinnedAt).not.toBeNull();
    // Repeating a pin keeps its original time.
    expect((await state(dashboard, { pinned: true })).pinnedAt).toBe(pinned.pinnedAt);
    const afterPin = await grouped();
    expect(afterPin.siteGroups?.find((group) => group.siteId === dashboard)).toMatchObject({
      siteId: dashboard,
      pinned: true,
      pinnedAt: pinned.pinnedAt,
    });
    expect(
      afterPin.siteGroups?.find((group) => group.siteId === newsletter)?.pinned,
    ).toBeUndefined();
    // A pin is plain-view state like an open: a root filter lists only the
    // Sites its listed chats created.
    const filtered = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      siteConversations: "group",
      search: "no chat says this",
      includePinned: false,
      limit: 10,
    });
    expect(filtered.siteGroups?.map((group) => group.siteId) ?? []).not.toContain(dashboard);
    const flatIds = async (search?: string) =>
      (
        await listSessionEntriesForSubject(db, workspace.workspaceId, {
          subjectId,
          parentSessionId: null,
          siteConversations: "include",
          ...(search ? { search } : {}),
          limit: 20,
        })
      ).sessions.map((row) => row.id);
    expect(await flatIds()).toContain(askNewsletter.id);
    expect(await flatIds("conversation")).toContain(askNewsletter.id);

    const archived = await state(newsletter, { archived: true });
    expect(archived).toMatchObject({ siteId: newsletter, pinned: false, archived: true });
    const afterArchive = await grouped();
    expect(afterArchive.siteGroups?.map((group) => group.siteId)).toEqual([dashboard]);
    // Its conversations leave the flat and search views too.
    expect(await flatIds()).not.toContain(askNewsletter.id);
    expect(await flatIds("conversation")).not.toContain(askNewsletter.id);
    // Its conversation no longer counts toward the project either.
    expect(afterArchive.totals?.groups.reduce((sum, group) => sum + group.total, 0)).toBe(
      totalBefore - 1,
    );
    // Personal: the other member still lists both, neither pinned.
    const theirs = await grouped(other);
    expect(new Set(theirs.siteGroups?.map((group) => group.siteId))).toEqual(
      new Set([dashboard, newsletter]),
    );
    expect(theirs.siteGroups?.some((group) => group.pinned)).toBe(false);
    // The Site itself is untouched: still active for everyone.
    const [site] = await admin<{ status: string }[]>`
      select status from workspace_artifacts where id = ${newsletter}::uuid`;
    expect(site?.status).toBe("active");

    // Restore, then archive again and bring it back by opening the Site.
    expect(await state(newsletter, { archived: false })).toMatchObject({ archived: false });
    expect((await grouped()).siteGroups?.map((group) => group.siteId)).toContain(newsletter);
    await state(newsletter, { archived: true });
    await recordSiteOpened(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      viewer: { privateSubject: ownPrivateSubject(subjectId) },
      siteId: newsletter,
    });
    expect((await grouped()).siteGroups?.map((group) => group.siteId)).toContain(newsletter);

    // A pin survives archive and returns with the row; unpin clears it.
    await state(dashboard, { archived: true });
    expect((await state(dashboard, { archived: false })).pinned).toBe(true);
    expect((await state(dashboard, { pinned: false })).pinnedAt).toBeNull();

    // Only a Site in the viewer's audience can be changed.
    await expect(state(crypto.randomUUID(), { pinned: true })).rejects.toBeInstanceOf(
      WorkspaceArtifactNotFoundError,
    );
  }, 60_000);

  test("orders Site rows by publishes only, not by chat activity, opens or changes to the Site's record", async () => {
    if (!available) return;
    const { workspace, subjectId } = await siteViewerWorkspace();
    const other = `user:site-order-other-${crypto.randomUUID()}`;
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId: other,
      permissions: ["workspace:read", "sessions:read", "artifacts:read"],
    });
    const chat = await session({ ...workspace, message: "Build two reports" });
    // A Site its chat published at `publishedAt`, record untouched since.
    const publishAt = async (title: string, publishedAt: string) => {
      const siteId = crypto.randomUUID();
      const versionId = crypto.randomUUID();
      const turnId = crypto.randomUUID();
      await admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`
          insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
            temporal_workflow_id, status, position, prompt, model, reasoning_effort,
            sandbox_backend, initiator_kind, initiator_subject_id)
          values (${turnId}, ${workspace.accountId}, ${workspace.workspaceId}, ${chat.id},
            ${crypto.randomUUID()}, ${`wf-${turnId}`}, 'completed', 1000, 'Build a page',
            'test-model', 'medium', 'none', 'subject', ${subjectId})`;
        await tx`
          insert into workspace_artifacts (id, account_id, workspace_id, slug, title,
            current_version_id, created_by_subject_id, visibility, created_at, updated_at)
          values (${siteId}, ${workspace.accountId}, ${workspace.workspaceId},
            ${`site-${siteId.slice(0, 8)}`}, ${title}, ${versionId}, ${subjectId},
            'workspace_shared', ${publishedAt}, ${publishedAt})`;
        await tx`
          insert into workspace_artifact_versions (id, account_id, workspace_id, artifact_id,
            revision, content_key, content_sha256, size_bytes, operation_key, source_session_id,
            source_turn_id, source_attempt_id, source_execution_generation, created_by_subject_id,
            created_at)
          values (${versionId}, ${workspace.accountId}, ${workspace.workspaceId}, ${siteId}, 1,
            ${`blob-${siteId}`}, ${"a".repeat(64)}, 10, ${`op-${siteId}`}, ${chat.id},
            ${turnId}, ${crypto.randomUUID()}, 1, ${subjectId}, ${publishedAt})`;
      });
      return { siteId, versionId };
    };
    const older = await publishAt("Older report", "2026-01-01T00:00:00.000Z");
    const newer = await publishAt("Newer report", "2026-02-01T00:00:00.000Z");
    // The chat that made both was last used before either was published.
    const setUpdatedAt = (sessionId: string, at: string) =>
      admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update sessions set updated_at = ${at} where id = ${sessionId}`;
      });
    await setUpdatedAt(chat.id, "2025-12-01T00:00:00.000Z");
    const siteGroups = async (viewer = subjectId) =>
      (
        await listSessionEntriesForSubject(db, workspace.workspaceId, {
          subjectId: viewer,
          parentSessionId: null,
          siteConversations: "group",
          includePinned: false,
          limit: 10,
        })
      ).siteGroups ?? [];
    const sites = async (viewer = subjectId) =>
      (await siteGroups(viewer)).map((group) => [group.siteId, group.updatedAt]);
    const untouched = [
      [newer.siteId, "2026-02-01T00:00:00.000Z"],
      [older.siteId, "2026-01-01T00:00:00.000Z"],
    ];
    expect(await sites()).toEqual(untouched);

    // One busy chat made both Sites (the Newsletter case): its later
    // messages and turns move neither of them.
    await setUpdatedAt(chat.id, "2030-01-01T00:00:00.000Z");
    expect(await sites()).toEqual(untouched);
    expect(await sites(other)).toEqual(untouched);
    const change = {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      artifactId: older.siteId,
      viewer: { privateSubject: ownPrivateSubject(subjectId) },
      actorSubjectId: subjectId,
      sourceSessionId: null,
      sourceTurnId: null,
      sourceAttemptId: null,
      sourceExecutionGeneration: null,
      sourceToolName: null,
    };

    // Archiving and restoring the Site, or any other write to its record, is
    // not activity: it would lift the Site for everyone.
    for (const status of ["archived", "active"] as const)
      await setWorkspaceArtifactStatus(db, {
        ...change,
        status,
        expectedCurrentVersionId: older.versionId,
        reason: "Tidy up",
        operationKey: crypto.randomUUID(),
      });
    await admin`update workspace_artifacts set updated_at = now() where id = ${older.siteId}`;
    // Its icon comes with the row, and setting it is not activity either.
    const avatar = { kind: "letters", letters: "NL", hue: 120 } as const;
    await updateWorkspaceArtifactAvatar(db, { ...change, avatar });
    expect(await sites()).toEqual(untouched);
    const listed = new Map((await siteGroups()).map((group) => [group.siteId, group]));
    expect(listed.get(older.siteId)?.avatar).toEqual(avatar);
    expect(listed.get(newer.siteId)).not.toHaveProperty("avatar");

    // Opening it is not activity, for the person who opens it or anyone else.
    await recordSiteOpened(db, {
      workspaceId: workspace.workspaceId,
      subjectId: other,
      viewer: { privateSubject: ownPrivateSubject(other) },
      siteId: older.siteId,
    });
    await recordSiteOpened(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      viewer: { privateSubject: ownPrivateSubject(subjectId) },
      siteId: older.siteId,
    });
    expect(await sites()).toEqual(untouched);
    expect(await sites(other)).toEqual(untouched);

    // A new version is activity for everyone; rolling back to the old one is not.
    const published = await publishWorkspaceArtifactVersion(db, {
      ...change,
      expectedCurrentVersionId: older.versionId,
      contentKey: `blob-${crypto.randomUUID()}`,
      contentSha256: "b".repeat(64),
      sizeBytes: 12,
      sourceKey: null,
      sourceSha256: null,
      sourceSizeBytes: null,
      requestedTools: [],
      operationKey: crypto.randomUUID(),
      persistContent: async () => undefined,
      discardContent: async () => undefined,
    });
    const afterPublish = await sites();
    expect(afterPublish[0]).toEqual([older.siteId, published.version.createdAt]);
    await rollbackWorkspaceArtifact(db, {
      ...change,
      versionId: older.versionId,
      expectedCurrentVersionId: published.version.id,
      reason: "Back to the first draft",
      operationKey: crypto.randomUUID(),
    });
    expect(await sites()).toEqual(afterPublish);

    // Messages and turns in the Site's own side chat do not move it either;
    // a version that chat publishes does, for everyone in the Site's audience.
    const sideChat = await session({
      ...workspace,
      message: "Make the header blue",
      metadata: { _opengeniSiteOrigin: { siteId: newer.siteId, title: "Newer report" } },
      privateOwnerSubjectId: subjectId,
      createdBy: { kind: "subject", subjectId },
    });
    await setUpdatedAt(sideChat.id, "2031-01-01T00:00:00.000Z");
    expect(await sites()).toEqual(afterPublish);
    expect(await sites(other)).toEqual(afterPublish);
    const sidePublish = "2032-01-01T00:00:00.000Z";
    const turnId = crypto.randomUUID();
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        insert into workspace_artifact_versions (id, account_id, workspace_id, artifact_id,
          revision, content_key, content_sha256, size_bytes, operation_key, source_session_id,
          source_turn_id, source_attempt_id, source_execution_generation, created_by_subject_id,
          created_at)
        values (${crypto.randomUUID()}, ${workspace.accountId}, ${workspace.workspaceId},
          ${newer.siteId}, 2, ${`blob-${crypto.randomUUID()}`}, ${"c".repeat(64)}, 10,
          ${`op-${crypto.randomUUID()}`}, ${sideChat.id}, ${turnId}, ${crypto.randomUUID()}, 1,
          ${subjectId}, ${sidePublish})`;
    });
    expect((await sites())[0]).toEqual([newer.siteId, sidePublish]);
    expect((await sites(other))[0]).toEqual([newer.siteId, sidePublish]);
  }, 60_000);

  test("a Site stays in its chat's project when people start or move conversations on it", async () => {
    if (!available) return;
    const { workspace, subjectId } = await siteViewerWorkspace();
    const project = await createChannel(db, { ...workspace, name: "UI/UX" });
    const elsewhere = await createChannel(db, { ...workspace, name: "Bugfixes" });
    const chat = await session({ ...workspace, message: "Audit it", channelId: project.id });
    const siteId = crypto.randomUUID();
    const versionId = crypto.randomUUID();
    const turnId = crypto.randomUUID();
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`
        insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
          temporal_workflow_id, status, position, prompt, model, reasoning_effort,
          sandbox_backend, initiator_kind, initiator_subject_id)
        values (${turnId}, ${workspace.accountId}, ${workspace.workspaceId}, ${chat.id},
          ${crypto.randomUUID()}, ${`wf-${turnId}`}, 'completed', 1000, 'Build a page',
          'test-model', 'medium', 'none', 'subject', ${subjectId})`;
      await tx`
        insert into workspace_artifacts (id, account_id, workspace_id, slug, title,
          current_version_id, created_by_subject_id, visibility)
        values (${siteId}, ${workspace.accountId}, ${workspace.workspaceId},
          ${`site-${siteId.slice(0, 8)}`}, 'Audit', ${versionId}, ${subjectId}, 'workspace_shared')`;
      await tx`
        insert into workspace_artifact_versions (id, account_id, workspace_id, artifact_id,
          revision, content_key, content_sha256, size_bytes, operation_key, source_session_id,
          source_turn_id, source_attempt_id, source_execution_generation, created_by_subject_id)
        values (${versionId}, ${workspace.accountId}, ${workspace.workspaceId}, ${siteId}, 1,
          ${`blob-${siteId}`}, ${"a".repeat(64)}, 10, ${`op-${siteId}`}, ${chat.id},
          ${turnId}, ${crypto.randomUUID()}, 1, ${subjectId})`;
    });
    const rows = async () =>
      (
        (
          await listSessionEntriesForSubject(db, workspace.workspaceId, {
            subjectId,
            parentSessionId: null,
            siteConversations: "group",
            includePinned: false,
            limit: 10,
          })
        ).siteGroups ?? []
      )
        .map((group) => [group.channelId, group.conversations])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
    const ask = (message: string) =>
      session({
        ...workspace,
        message,
        // The API passes "no project" on as null, never omitted.
        channelId: null,
        metadata: { _opengeniSiteOrigin: { siteId, title: "Audit" } },
        privateOwnerSubjectId: subjectId,
        createdBy: { kind: "subject", subjectId },
      });
    expect(await rows()).toEqual([[project.id, 0]]);

    // A new conversation is filed with its Site, so the Site keeps its place.
    const first = await ask("Hello test");
    expect(first.channelId).toBe(project.id);
    expect(await rows()).toEqual([[project.id, 1]]);

    // A conversation someone moves elsewhere nests there, and the Site stays
    // in its own project, with or without conversations left in it.
    await setSessionChannel(db, {
      workspaceId: workspace.workspaceId,
      sessionId: first.id,
      channelId: elsewhere.id,
    });
    expect(await rows()).toEqual(
      [
        [project.id, 0],
        [elsewhere.id, 1],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    await setSessionChannel(db, {
      workspaceId: workspace.workspaceId,
      sessionId: first.id,
      channelId: null,
    });
    expect(await rows()).toEqual(
      [
        [project.id, 0],
        [null, 1],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
    await ask("Another question");
    expect(await rows()).toEqual(
      [
        [project.id, 1],
        [null, 1],
      ].sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    );
  }, 60_000);

  test("bounds Site rows and reports the omission", async () => {
    if (!available) return;
    const { workspace, subjectId } = await siteViewerWorkspace();
    // One conversation in each of more Sites than the bound.
    for (let index = 0; index <= SITE_CONVERSATION_GROUP_LIMIT; index += 1)
      await session({
        ...workspace,
        message: `Site ${index}`,
        metadata: { _opengeniSiteOrigin: { siteId: crypto.randomUUID(), title: `Site ${index}` } },
        privateOwnerSubjectId: subjectId,
        createdBy: { kind: "subject", subjectId },
      });
    // A Site last published (here: first asked) long ago, whose conversation
    // is active now and needs this person. Its row keeps its old time, but the
    // bound must not cut it, or its conversation is listed nowhere.
    const busySiteId = crypto.randomUUID();
    const busy = await session({
      ...workspace,
      message: "Busy old Site",
      metadata: { _opengeniSiteOrigin: { siteId: busySiteId, title: "Busy old Site" } },
      privateOwnerSubjectId: subjectId,
      createdBy: { kind: "subject", subjectId },
    });
    await admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set created_at = '2025-01-01T00:00:00.000Z',
        updated_at = now() + interval '1 minute', status = 'requires_action'
        where id = ${busy.id}`;
    });
    const page = await listSessionEntriesForSubject(db, workspace.workspaceId, {
      subjectId,
      parentSessionId: null,
      siteConversations: "group",
      includePinned: false,
      limit: 10,
    });
    expect(page.siteGroups).toHaveLength(SITE_CONVERSATION_GROUP_LIMIT);
    expect(page.siteGroupsTruncated).toBe(true);
    // The newest Sites are the ones kept.
    expect(page.siteGroups?.[0]?.title).toBe(`Site ${SITE_CONVERSATION_GROUP_LIMIT}`);
    // The busy Site is kept, at its own old time (so it sorts last), and the
    // two Sites nobody touched since are the ones cut.
    expect(page.siteGroups?.at(-1)).toMatchObject({
      siteId: busySiteId,
      updatedAt: "2025-01-01T00:00:00.000Z",
      attention: 1,
    });
    const titles = new Set(page.siteGroups?.map((group) => group.title));
    expect(titles.has("Site 0")).toBe(false);
    expect(titles.has("Site 1")).toBe(false);
    expect(titles.has("Site 2")).toBe(true);
  }, 180_000);

  test("keeps project, creator, and date filters bound to their continuation cursor", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:filtered-pages";
    await grantMember(workspace, subjectId);
    const projectA = await createChannel(db, { ...workspace, name: "Filtered project A" });
    const projectB = await createChannel(db, { ...workspace, name: "Filtered project B" });
    const ada = { kind: "subject" as const, subjectId: "user:ada" };
    const newerA = await session({
      ...workspace,
      message: "filtered newer A",
      channelId: projectA.id,
      createdBy: ada,
    });
    const olderA = await session({
      ...workspace,
      message: "filtered older A",
      channelId: projectA.id,
      createdBy: ada,
    });
    const projectBRow = await session({
      ...workspace,
      message: "filtered project B",
      channelId: projectB.id,
      createdBy: { kind: "service", subjectId: "service:scheduler" },
    });
    const unfiled = await session({
      ...workspace,
      message: "filtered unfiled",
      channelId: null,
    });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
        update sessions
        set created_at = case id
              when ${newerA.id} then '2026-09-04T08:00:00.000Z'::timestamptz
              when ${olderA.id} then '2026-09-03T08:00:00.000Z'::timestamptz
              when ${projectBRow.id} then '2026-09-04T07:00:00.000Z'::timestamptz
              when ${unfiled.id} then '2026-09-02T08:00:00.000Z'::timestamptz
              else created_at
            end,
            updated_at = case id
              when ${newerA.id} then '2026-09-04T10:00:00.000Z'::timestamptz
              when ${olderA.id} then '2026-09-03T10:00:00.000Z'::timestamptz
              when ${projectBRow.id} then '2026-09-04T11:00:00.000Z'::timestamptz
              when ${unfiled.id} then '2026-09-02T10:00:00.000Z'::timestamptz
              else updated_at
            end
        where id in (${newerA.id}, ${olderA.id}, ${projectBRow.id}, ${unfiled.id})
      `,
    );

    const firstProjectPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      channelId: projectA.id,
      limit: 1,
    });
    expect(firstProjectPage.sessions.map((row) => row.id)).toEqual([newerA.id]);
    const projectCursor = decodeSessionListCursor(firstProjectPage.nextCursor!);
    expect(projectCursor).toMatchObject({ kind: "keyset" });
    const [beforeMove] = await admin<
      { updated_at: Date; activity_xid: string }[]
    >`select updated_at, activity_xid::text from sessions where id = ${projectBRow.id}`;
    expect(
      await setSessionChannel(db, {
        workspaceId: workspace.workspaceId,
        sessionId: projectBRow.id,
        channelId: projectA.id,
      }),
    ).toBe(true);
    const [afterMove] = await admin<
      { updated_at: Date; activity_xid: string }[]
    >`select updated_at, activity_xid::text from sessions where id = ${projectBRow.id}`;
    expect(afterMove!.updated_at.getTime()).toBe(beforeMove!.updated_at.getTime());
    expect(BigInt(afterMove!.activity_xid)).toBeGreaterThan(BigInt(beforeMove!.activity_xid));
    const secondProjectPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      channelId: projectA.id,
      cursor: projectCursor!,
      limit: 1,
    });
    expect(secondProjectPage.sessions.map((row) => row.id)).toEqual([olderA.id]);
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        channelId: projectB.id,
        cursor: projectCursor!,
        limit: 1,
      }),
    ).rejects.toBeInstanceOf(SessionListCursorError);

    const creatorPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      createdBy: ada,
    });
    expect(creatorPage.sessions.map((row) => row.id)).toEqual([newerA.id, olderA.id]);

    const currentDatePage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      updatedFrom: new Date("2026-09-04T00:00:00.000Z"),
      updatedBefore: new Date("2026-09-05T00:00:00.000Z"),
    });
    expect(currentDatePage.sessions.map((row) => row.id)).toEqual([projectBRow.id, newerA.id]);

    const createdCurrentDatePage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      createdFrom: new Date("2026-09-04T00:00:00.000Z"),
      createdBefore: new Date("2026-09-05T00:00:00.000Z"),
    });
    expect(createdCurrentDatePage.sessions.map((row) => row.id)).toEqual([
      projectBRow.id,
      newerA.id,
    ]);

    const unfiledPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      channelId: null,
    });
    expect(unfiledPage.sessions.map((row) => row.id)).toEqual([unfiled.id]);
  }, 60_000);

  test("a creator filter without a kind pages every session that subject created", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:creator-any-kind";
    await grantMember(workspace, subjectId);
    // Older API-key sessions froze the key as a subject, newer ones as a service.
    const keySubjectId = `api_key:${crypto.randomUUID()}`;
    const label = "Codex operator";
    const legacy = await session({
      ...workspace,
      message: "legacy key session",
      createdBy: { kind: "subject", subjectId: keySubjectId, label },
    });
    const current = await session({
      ...workspace,
      message: "current key session",
      createdBy: { kind: "service", subjectId: keySubjectId, label },
    });
    await session({
      ...workspace,
      message: "someone else",
      createdBy: { kind: "subject", subjectId: "user:ada" },
    });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
        update sessions
        set updated_at = case id
              when ${current.id} then '2026-09-04T10:00:00.000Z'::timestamptz
              else '2026-09-03T10:00:00.000Z'::timestamptz
            end
        where id in (${legacy.id}, ${current.id})
      `,
    );

    const firstPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      createdBy: { subjectId: keySubjectId },
      limit: 1,
    });
    expect(firstPage.sessions.map((row) => row.id)).toEqual([current.id]);
    const cursor = decodeSessionListCursor(firstPage.nextCursor!);
    const secondPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      createdBy: { subjectId: keySubjectId },
      cursor: cursor!,
      limit: 1,
    });
    expect(secondPage.sessions.map((row) => row.id)).toEqual([legacy.id]);
    // A kindless cursor is its own filter domain.
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        createdBy: { kind: "service", subjectId: keySubjectId },
        cursor: cursor!,
        limit: 1,
      }),
    ).rejects.toBeInstanceOf(SessionListCursorError);

    const serviceOnly = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      createdBy: { kind: "service", subjectId: keySubjectId },
    });
    expect(serviceOnly.sessions.map((row) => row.id)).toEqual([current.id]);
  }, 60_000);

  test("lists for non-member api_key subjects — workspace-scoped keys have no membership row", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    // Deliberately NO grantMember for this subject: a workspace-scoped API key
    // is authorized by requireAccessGrant from its api_keys row, never through
    // a workspace_memberships row. Listing must work anyway (this is the geni
    // fleet-view regression: session-list implementation's membership gate 403'd every api_key
    // principal platform-wide).
    const apiKeySubject = "api_key:00000000-0000-4000-8000-000000000001";
    const first = await session({ ...workspace, message: "api key first" });
    const second = await session({ ...workspace, message: "api key second" });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set updated_at = now() - interval '1 minute' where id = ${first.id}`,
    );

    const page = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: apiKeySubject,
      limit: 1,
    });
    expect(page.pinned).toEqual([]);
    // The explicit backdated write is still the newest transaction activity.
    expect(page.sessions.map((row) => row.id)).toEqual([first.id]);
    expect(page.sessions[0]!.pinned).toBe(false);
    expect(page.nextCursor).toBeTruthy();

    const decoded = decodeSessionListCursor(page.nextCursor!);
    expect(decoded).not.toBeNull();
    const continuation = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: apiKeySubject,
      limit: 1,
      cursor: decoded!,
    });
    expect(continuation.sessions.map((row) => row.id)).toEqual([second.id]);

    // People are still authorized exclusively through memberships: a user
    // subject with no membership row stays denied.
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId: "user:never-a-member",
      }),
    ).rejects.toBeInstanceOf(SessionListAccessError);
  }, 60_000);

  test("fences later activity out of a bounded keyset traversal", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    await grantMember(workspace, "user:snapshot");
    const oldest = await session({ ...workspace, message: "snapshot oldest" });
    const middle = await session({ ...workspace, message: "snapshot middle" });
    const newest = await session({ ...workspace, message: "snapshot newest" });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
        update sessions
        set updated_at = case id
          when ${oldest.id} then now() - interval '3 minutes'
          when ${middle.id} then now() - interval '2 minutes'
          when ${newest.id} then now() - interval '1 minute'
          else updated_at
        end
        where id in (${oldest.id}, ${middle.id}, ${newest.id})
      `,
    );

    const firstPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: "user:snapshot",
      limit: 1,
    });
    expect(firstPage.sessions.map((row) => row.id)).toEqual([newest.id]);
    const cursor = decodeSessionListCursor(firstPage.nextCursor!);
    expect(cursor).toMatchObject({
      kind: "keyset",
      search: null,
      parentSessionFilter: "all",
    });

    // Activity committed after page one belongs to the next traversal. It may
    // move above this cursor, but it cannot duplicate or destabilize the
    // bounded chain already in progress.
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set updated_at = now() + interval '1 minute' where id = ${middle.id}`,
    );

    const secondPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: "user:snapshot",
      limit: 1,
      cursor: cursor!,
    });
    expect(secondPage.sessions.map((row) => row.id)).toEqual([oldest.id]);
    expect(secondPage.sessions.map((row) => row.id)).not.toContain(newest.id);
    expect(secondPage.sessions.map((row) => row.id)).not.toContain(middle.id);
    expect(secondPage.nextCursor).toBeNull();

    const refreshed = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: "user:snapshot",
      limit: 1,
    });
    expect(refreshed.sessions.map((row) => row.id)).toEqual([middle.id]);
  }, 60_000);

  test("validates keyset cursors and continues legacy snapshots during rollout", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:cursor-errors";
    await grantMember(workspace, subjectId);
    await session({ ...workspace, message: "cursor first" });
    await session({ ...workspace, message: "cursor second" });
    const firstPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
    });
    const cursor = decodeSessionListCursor(firstPage.nextCursor!);
    expect(cursor).not.toBeNull();

    // A pre-v2 replica ignores the new fields and decodes this envelope as a
    // legacy snapshot cursor. The reserved snapshot never exists, so mixed
    // rollout traffic reaches the SDK/browser's typed 410 rebase path instead
    // of the old decoder's unrecoverable 400 path.
    const rollingEnvelope = JSON.parse(
      Buffer.from(firstPage.nextCursor!, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    expect(rollingEnvelope).toMatchObject({
      version: 4,
      snapshotId: "00000000-0000-4000-8000-000000000000",
      offset: 0,
    });
    const legacyReplicaCursor = {
      kind: "snapshot" as const,
      snapshotId: rollingEnvelope.snapshotId as string,
      offset: rollingEnvelope.offset as number,
      parentSessionFilter: rollingEnvelope.parentSessionFilter as string,
      search: rollingEnvelope.search as string | null,
      archiveMode: rollingEnvelope.archiveMode as "active" | "archived",
    };
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        limit: 1,
        cursor: legacyReplicaCursor,
      }),
    ).rejects.toBeInstanceOf(SessionListCursorExpiredError);

    for (const invalidSortAt of [
      "0000-01-01T00:00:00.000000Z",
      "2026-02-30T00:00:00.000000Z",
      "2026-01-01T00:00:00.000Z",
    ]) {
      expect(
        decodeSessionListCursor(
          Buffer.from(JSON.stringify({ ...rollingEnvelope, sortAt: invalidSortAt })).toString(
            "base64url",
          ),
        ),
      ).toBeNull();
    }

    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        limit: 1,
        cursor: { ...cursor!, search: "different-filter" },
      }),
    ).rejects.toBeInstanceOf(SessionListCursorError);
    const sessionIds = firstPage.sessions.map((row) => row.id);
    const [legacy] = await admin<{ id: string }[]>`
      insert into session_list_snapshots (
        account_id, workspace_id, subject_id, parent_session_filter,
        ordinary_session_ids, expires_at
      ) values (
        ${workspace.accountId}, ${workspace.workspaceId}, ${subjectId}, 'all',
        ${sessionIds}::uuid[], now() + interval '10 minutes'
      ) returning id`;
    const legacyCursor = {
      kind: "snapshot" as const,
      snapshotId: legacy!.id,
      offset: 0,
      parentSessionFilter: "all",
      search: null,
      archiveMode: "active" as const,
    };
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        limit: 1,
        cursor: legacyCursor,
      }),
    ).resolves.toMatchObject({ sessions: [{ id: sessionIds[0] }] });

    await admin`delete from session_list_snapshots where id = ${legacy!.id}`;
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        limit: 1,
        cursor: legacyCursor,
      }),
    ).rejects.toBeInstanceOf(SessionListCursorExpiredError);
  }, 60_000);

  test("applies host root/exact scope inside list snapshots and fills pages after revocation", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:host-session-scope";
    await grantMember(workspace, subjectId);
    const root = await session({ ...workspace, message: "authorized root" });
    const child = await session({
      ...workspace,
      message: "authorized child",
      parentSessionId: root.id,
    });
    const grandchild = await session({
      ...workspace,
      message: "authorized grandchild",
      parentSessionId: child.id,
    });
    const exact = await session({ ...workspace, message: "authorized exact" });
    const hidden = await session({ ...workspace, message: "hidden" });

    const scoped = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      authorizationScope: {
        kind: "scoped",
        rootSessionIds: [root.id],
        sessionIds: [exact.id],
      },
    });
    expect(new Set(scoped.sessions.map((row) => row.id))).toEqual(
      new Set([root.id, child.id, grandchild.id, exact.id]),
    );
    expect(scoped.sessions.map((row) => row.id)).not.toContain(hidden.id);
    const scopedById = new Map(scoped.sessions.map((row) => [row.id, row]));
    expect(scopedById.get(child.id)?.parentSessionId).toBe(root.id);
    expect(scopedById.get(root.id)?.treeStats?.totalDescendants).toBe(2);
    expect(scopedById.get(exact.id)).toMatchObject({
      parentSessionId: null,
      treeStats: {
        directChildren: 0,
        totalDescendants: 0,
        runningDescendants: 0,
        queuedDescendants: 0,
        waitingDescendants: 0,
        attentionDescendants: 0,
        pausedDescendants: 0,
        pausedWorkDescendants: 0,
        failedDescendants: 0,
        unreadFailedDescendants: 0,
        unreadDescendants: 0,
        activelyWorkingDescendants: 0,
        truncated: false,
      },
    });

    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      update sessions
      set updated_at = case id
        when ${root.id} then now()
        when ${child.id} then now() - interval '1 minute'
        when ${grandchild.id} then now() - interval '2 minutes'
        when ${exact.id} then now() - interval '3 minutes'
        else now() - interval '4 minutes'
      end
      where workspace_id = ${workspace.workspaceId}`,
    );
    const first = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
      authorizationScope: { kind: "all" },
    });
    expect(first.sessions.map((row) => row.id)).toEqual([root.id]);
    const cursor = decodeSessionListCursor(first.nextCursor!);
    expect(cursor).not.toBeNull();

    // Everything between the first row and the two exact survivors is revoked.
    // The continuation must scan through those stale snapshot ids and fill the
    // page with the next currently authorized row instead of returning empty.
    const afterRevocation = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
      cursor: cursor!,
      authorizationScope: {
        kind: "scoped",
        rootSessionIds: [],
        sessionIds: [exact.id, hidden.id],
      },
    });
    expect(afterRevocation.sessions.map((row) => row.id)).toEqual([exact.id]);
    expect(afterRevocation.nextCursor).toBeTruthy();
    const finalPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
      cursor: decodeSessionListCursor(afterRevocation.nextCursor!)!,
      authorizationScope: {
        kind: "scoped",
        rootSessionIds: [],
        sessionIds: [exact.id, hidden.id],
      },
    });
    expect(finalPage.sessions.map((row) => row.id)).toEqual([hidden.id]);
    expect(finalPage.nextCursor).toBeNull();
  }, 60_000);

  test("treats percent, underscore, and backslash as literal search text", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    await grantMember(workspace, "user:literals");
    const percent = await session({ ...workspace, message: "literal 100% complete" });
    const underscore = await session({ ...workspace, message: "literal under_score" });
    const backslash = await session({ ...workspace, message: String.raw`literal back\slash` });

    const matchingIds = async (search: string) =>
      (
        await listSessionsForSubject(db, workspace.workspaceId, {
          subjectId: "user:literals",
          search,
        })
      ).sessions.map((row) => row.id);
    expect(await matchingIds("100%"), "percent must not become a wildcard").toEqual([percent.id]);
    expect(await matchingIds("under_score"), "underscore must not become a wildcard").toEqual([
      underscore.id,
    ]);
    expect(await matchingIds(String.raw`back\slash`), "backslash must remain literal").toEqual([
      backslash.id,
    ]);
  }, 60_000);

  test("removing a workspace member cleans only that subject's pins and snapshots", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const foreign = await freshWorkspace();
    const subjectId = "user:removed-member";
    const retainedSubjectId = "user:retained-member";
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId,
      permissions: ["sessions:read"],
    });
    await grantWorkspaceAccess(db, {
      ...workspace,
      subjectId: retainedSubjectId,
      permissions: ["sessions:read"],
    });
    await grantWorkspaceAccess(db, {
      ...foreign,
      subjectId,
      permissions: ["sessions:read"],
    });

    const target = await session({ ...workspace, message: "removed member pin" });
    await session({ ...workspace, message: "removed member snapshot" });
    await session({ ...workspace, message: "retained member first" });
    await session({ ...workspace, message: "retained member second" });
    await session({ ...foreign, message: "foreign member first" });
    await session({ ...foreign, message: "foreign member second" });

    const removedPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
    });
    expect(removedPage.nextCursor).toBeTruthy();
    const retainedPage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: retainedSubjectId,
      limit: 1,
    });
    expect(retainedPage.nextCursor).toBeTruthy();
    const foreignPage = await listSessionsForSubject(db, foreign.workspaceId, {
      subjectId,
      limit: 1,
    });
    expect(foreignPage.nextCursor).toBeTruthy();
    // New lists are stateless keysets, but rolling deploys may still have live
    // legacy snapshot cursors. Seed one per subject/workspace to prove member
    // removal continues cleaning only the revoked subject's legacy state.
    await admin`
      insert into session_list_snapshots (
        account_id, workspace_id, subject_id, parent_session_filter,
        ordinary_session_ids, expires_at
      ) values
        (${workspace.accountId}, ${workspace.workspaceId}, ${subjectId}, 'all', '{}'::uuid[], now() + interval '10 minutes'),
        (${workspace.accountId}, ${workspace.workspaceId}, ${retainedSubjectId}, 'all', '{}'::uuid[], now() + interval '10 minutes'),
        (${foreign.accountId}, ${foreign.workspaceId}, ${subjectId}, 'all', '{}'::uuid[], now() + interval '10 minutes')`;

    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: target.id,
      pinned: true,
    });

    expect(await removeMemberAsAdmin(db, workspace, subjectId)).toBe(true);
    const [counts] = await admin<{ memberships: number; pins: number }[]>`
      select
        (select count(*)::int from workspace_memberships
          where workspace_id = ${workspace.workspaceId} and subject_id = ${subjectId}) as memberships,
        (select count(*)::int from session_pins
          where workspace_id = ${workspace.workspaceId} and subject_id = ${subjectId}) as pins`;
    expect(counts).toEqual({ memberships: 0, pins: 0 });

    const [snapshotCounts] = await admin<
      {
        removedWorkspace: number;
        retainedMember: number;
        foreignWorkspace: number;
        targetOrphans: number;
      }[]
    >`
      select
        (select count(*)::int from session_list_snapshots
          where workspace_id = ${workspace.workspaceId} and subject_id = ${subjectId}) as "removedWorkspace",
        (select count(*)::int from session_list_snapshots
          where workspace_id = ${workspace.workspaceId} and subject_id = ${retainedSubjectId}) as "retainedMember",
        (select count(*)::int from session_list_snapshots
          where workspace_id = ${foreign.workspaceId} and subject_id = ${subjectId}) as "foreignWorkspace",
        (select count(*)::int
          from session_list_snapshots snapshot
          left join workspace_memberships membership
            on membership.workspace_id = snapshot.workspace_id
           and membership.subject_id = snapshot.subject_id
          where snapshot.workspace_id = ${workspace.workspaceId}
            and membership.id is null) as "targetOrphans"`;
    expect(snapshotCounts).toEqual({
      removedWorkspace: 0,
      retainedMember: 1,
      foreignWorkspace: 1,
      targetOrphans: 0,
    });
  }, 60_000);

  test("rejects stale authorized listing after removal and cleans legacy cursor state", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const staleSubject = "user:stale-list";

    await grantMember(workspace, staleSubject);

    const staleTarget = await session({ ...workspace, message: "stale list first" });
    await session({ ...workspace, message: "stale list second" });

    // The API already obtained a grant, then removal commits before the listing
    // transaction starts. The live membership check must reject the stale
    // request even though keyset cursors carry no server-side member state.
    expect(await getWorkspaceGrant(db, staleSubject, workspace.workspaceId)).not.toBeNull();
    const stalePage = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: staleSubject,
      limit: 1,
    });
    expect(stalePage.nextCursor).toBeTruthy();
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: staleSubject,
      sessionId: staleTarget.id,
      pinned: true,
    });
    await admin`
      insert into session_list_snapshots (
        account_id, workspace_id, subject_id, parent_session_filter,
        ordinary_session_ids, expires_at
      ) values (
        ${workspace.accountId}, ${workspace.workspaceId}, ${staleSubject}, 'all',
        '{}'::uuid[], now() + interval '10 minutes'
      )`;
    expect(await removeMemberAsAdmin(db, workspace, staleSubject)).toBe(true);
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId: staleSubject,
        limit: 1,
      }),
    ).rejects.toBeInstanceOf(SessionListAccessError);
    const [staleCounts] = await admin<
      { memberships: number; pins: number; snapshots: number; orphans: number }[]
    >`
      select
        (select count(*)::int from workspace_memberships
          where workspace_id = ${workspace.workspaceId} and subject_id = ${staleSubject}) as memberships,
        (select count(*)::int from session_pins
          where workspace_id = ${workspace.workspaceId} and subject_id = ${staleSubject}) as pins,
        (select count(*)::int from session_list_snapshots
          where workspace_id = ${workspace.workspaceId} and subject_id = ${staleSubject}) as snapshots,
        (select count(*)::int
          from session_list_snapshots snapshot
          left join workspace_memberships membership
            on membership.workspace_id = snapshot.workspace_id
           and membership.subject_id = snapshot.subject_id
          where snapshot.workspace_id = ${workspace.workspaceId}
            and membership.id is null) as orphans`;
    expect(staleCounts).toEqual({ memberships: 0, pins: 0, snapshots: 0, orphans: 0 });
  }, 60_000);

  test("rejects a paused authorized listing after removal wins the personal-state fence", async () => {
    if (!available || !shared) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:removal-first";
    await grantMember(workspace, subjectId);
    const target = await session({ ...workspace, message: "removal-first target" });
    await session({ ...workspace, message: "removal-first overflow" });

    const existing = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
    });
    expect(existing.nextCursor).toBeTruthy();
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: target.id,
      pinned: true,
    });
    expect(await getWorkspaceGrant(db, subjectId, workspace.workspaceId)).not.toBeNull();

    const barrier = postgres(shared.adminUrl, { max: 1 });
    const removalClient = createDb(shared.appUrl, { max: 1 });
    const listingClient = createDb(shared.appUrl, { max: 1 });
    const barrierClass = 81326027;
    const removalLock = 1;
    const triggerFunction = "sessionpin_test_removal_first_barrier";
    const triggerName = "sessionpin_test_removal_first_membership_barrier";
    let removalPromise: Promise<boolean> | null = null;
    let listingPromise: Promise<Awaited<ReturnType<typeof listSessionsForSubject>>> | null = null;
    try {
      await barrier.unsafe(`
        create function ${triggerFunction}() returns trigger
        language plpgsql as $$
        begin
          perform pg_advisory_xact_lock(${barrierClass}, ${removalLock});
          return old;
        end
        $$;
        create trigger ${triggerName}
          before delete on workspace_memberships
          for each row when (
            old.workspace_id = '${workspace.workspaceId}'::uuid
            and old.subject_id = '${subjectId}'
          ) execute function ${triggerFunction}();
      `);
      await barrier`select pg_advisory_lock(${barrierClass}, ${removalLock})`;

      removalPromise = removeMemberAsAdmin(removalClient.db, workspace, subjectId);
      await waitForAdvisoryWait(admin, barrierClass, removalLock);

      // Start listing while removal owns the personal-state fence. The list must
      // wait on its shared counterpart before checking membership.
      listingPromise = listSessionsForSubject(listingClient.db, workspace.workspaceId, {
        subjectId,
        limit: 1,
      });
      await waitForDatabaseQueryWait(admin, "pg_advisory_xact_lock_shared");

      // The stale authorization is intentionally held while removal owns the
      // personal-state fence. Release the native barrier, wait for removal to
      // commit, then assert the waiting list observes no membership.
      await barrier`select pg_advisory_unlock(${barrierClass}, ${removalLock})`;
      expect(await removalPromise).toBe(true);
      await expect(listingPromise).rejects.toBeInstanceOf(SessionListAccessError);

      const [counts] = await admin<
        { memberships: number; pins: number; snapshots: number; orphans: number }[]
      >`
        select
          (select count(*)::int from workspace_memberships
            where workspace_id = ${workspace.workspaceId} and subject_id = ${subjectId}) as memberships,
          (select count(*)::int from session_pins
            where workspace_id = ${workspace.workspaceId} and subject_id = ${subjectId}) as pins,
          (select count(*)::int from session_list_snapshots
            where workspace_id = ${workspace.workspaceId} and subject_id = ${subjectId}) as snapshots,
          (select count(*)::int
            from session_list_snapshots snapshot
            left join workspace_memberships membership
              on membership.workspace_id = snapshot.workspace_id
             and membership.subject_id = snapshot.subject_id
            where snapshot.workspace_id = ${workspace.workspaceId}
              and membership.id is null) as orphans`;
      expect(counts).toEqual({ memberships: 0, pins: 0, snapshots: 0, orphans: 0 });
    } finally {
      await barrier`select pg_advisory_unlock_all()`.catch(() => undefined);
      await barrier
        .unsafe(`
        drop trigger if exists ${triggerName} on workspace_memberships;
        drop function if exists ${triggerFunction}();
      `)
        .catch(() => undefined);
      await barrier.end().catch(() => undefined);
      await Promise.allSettled([listingPromise, removalPromise].filter(Boolean));
      await removalClient.close().catch(() => undefined);
      await listingClient.close().catch(() => undefined);
    }
  }, 60_000);

  test("forces read committed over a connection-local repeatable-read default", async () => {
    if (!available || !shared) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:explicit-read-committed";
    await grantMember(workspace, subjectId);
    await session({ ...workspace, message: "explicit isolation first" });
    await session({ ...workspace, message: "explicit isolation second" });

    const ambientClient = createDb(shared.appUrl, {
      max: 1,
      isolationLevel: "repeatable read",
    });
    try {
      // The startup parameter applies only to this postgres-js pool. The
      // direct query proves this connection inherited REPEATABLE READ. Observe
      // the transaction options at the database boundary to prove the list
      // overrides it without relying on the retired snapshot INSERT path.
      const ambient = await ambientClient.db.execute<{ default_transaction_isolation: string }>(
        sql`show default_transaction_isolation`,
      );
      expect(ambient).toEqual([{ default_transaction_isolation: "repeatable read" }]);

      const transaction = ambientClient.db.transaction.bind(ambientClient.db);
      let observedIsolation: string | undefined;
      const observingDb = new Proxy(ambientClient.db, {
        get(targetDb, property, receiver) {
          if (property === "transaction") {
            return async (...args: Parameters<typeof transaction>) => {
              observedIsolation = args[1]?.isolationLevel;
              return await transaction(...args);
            };
          }
          const value = Reflect.get(targetDb, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(targetDb) : value;
        },
      });
      const page = await listSessionsForSubject(observingDb, workspace.workspaceId, {
        subjectId,
        limit: 1,
      });
      expect(observedIsolation).toBe("read committed");
      expect(page.sessions).toHaveLength(1);
      expect(page.nextCursor).toBeTruthy();
    } finally {
      await ambientClient.close().catch(() => undefined);
    }
  }, 60_000);

  test("retries two serialization failures before returning a real list page", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:list-serialization-retry";
    await grantMember(workspace, subjectId);
    const target = await session({ ...workspace, message: "serialization retry target" });

    const transaction = db.transaction.bind(db);
    let attempts = 0;
    const retryingDb = new Proxy(db, {
      get(targetDb, property, receiver) {
        if (property === "transaction") {
          return async (...args: Parameters<typeof transaction>) => {
            attempts += 1;
            if (attempts <= 2) {
              throw Object.assign(new Error("synthetic PostgreSQL serialization failure"), {
                code: "40001",
              });
            }
            return await transaction(...args);
          };
        }
        const value = Reflect.get(targetDb, property, receiver) as unknown;
        return typeof value === "function" ? value.bind(targetDb) : value;
      },
    });

    const page = await listSessionsForSubject(retryingDb, workspace.workspaceId, {
      subjectId,
      limit: 10,
    });

    expect(attempts).toBe(3);
    expect(page.pinned).toEqual([]);
    expect(page.sessions.map((row) => row.id)).toEqual([target.id]);
  });

  test("acknowledges only the target frontier when a sibling has a higher meaningful sequence", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:correlated-attention";
    await grantMember(workspace, subjectId);
    const target = await session({ ...workspace, message: "short answer" });
    const sibling = await session({ ...workspace, message: "longer conversation" });
    const [answer] = await appendSessionEvents(db, workspace.workspaceId, target.id, [
      { type: "agent.message.completed", payload: { text: "Target answer" } },
    ]);
    await appendSessionEvents(
      db,
      workspace.workspaceId,
      sibling.id,
      Array.from({ length: 20 }, (_, index) => ({
        type: "agent.message.completed" as const,
        payload: { text: `Sibling answer ${index}` },
      })),
    );
    const acknowledged = await setSessionAttention(db, {
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: target.id,
      unread: false,
      acknowledgedThroughSequence: answer!.sequence,
    });
    expect(acknowledged).toMatchObject({ id: target.id, unread: false });
    const [persisted] = await admin<{ acknowledged: number; manual: number | null }[]>`
      select acknowledged_sequence as acknowledged, manually_unread_through as manual
      from session_pins where workspace_id = ${workspace.workspaceId}
        and session_id = ${target.id} and subject_id = ${subjectId}
    `;
    expect(persisted).toEqual({ acknowledged: answer!.sequence, manual: null });
    expect(
      await getSessionForSubject(db, workspace.workspaceId, target.id, subjectId),
    ).toMatchObject({ unread: false });
    const page = await listSessionsForSubject(db, workspace.workspaceId, { subjectId, limit: 10 });
    expect(page.sessions.find((row) => row.id === target.id)?.unread).toBe(false);
    expect(page.sessions.find((row) => row.id === sibling.id)?.unread).toBe(true);

    await appendSessionEvents(db, workspace.workspaceId, target.id, [
      { type: "agent.message.completed", payload: { text: "New target answer" } },
    ]);
    expect(
      await setSessionAttention(db, {
        workspaceId: workspace.workspaceId,
        subjectId,
        sessionId: target.id,
        unread: false,
        acknowledgedThroughSequence: answer!.sequence,
      }),
    ).toMatchObject({ unread: true });
  });

  test("keeps acknowledgment and actively-working state durable and subject-specific", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const target = await session({ ...workspace, message: "attention target" });
    const subject = "user:attention-one";
    const otherSubject = "user:attention-two";
    await grantMember(workspace, subject);
    await grantMember(workspace, otherSubject);

    const forcedUnread = await setSessionAttention(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      unread: true,
      expectedVersion: 0,
    });
    expect(forcedUnread).toMatchObject({
      pinned: false,
      pinVersion: 0,
      unread: true,
      activelyWorking: false,
      attentionVersion: 1,
      archived: false,
      archiveVersion: 0,
    });
    const cleared = await setSessionAttention(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      unread: false,
      expectedVersion: 1,
    });
    expect(cleared).toMatchObject({ unread: false, attentionVersion: 2 });

    await appendSessionEvents(
      db,
      workspace.workspaceId,
      target.id,
      Array.from({ length: 5 }, (_, index) => ({
        type: "agent.message.completed" as const,
        payload: { text: `Attention event ${index + 1}` },
      })),
    );

    expect(await getSessionForSubject(db, workspace.workspaceId, target.id, subject)).toMatchObject(
      { unread: true, activelyWorking: false, attentionVersion: 2 },
    );

    // The browser rendered through sequence 3, then sequence 5 arrived before
    // its acknowledgement request reached the API. Only the rendered frontier
    // is consumed; the unseen newer events remain unread.
    const partialRead = await setSessionAttention(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      unread: false,
      acknowledgedThroughSequence: 3,
      expectedVersion: 2,
    });
    expect(partialRead).toMatchObject({
      unread: true,
      activelyWorking: false,
      attentionVersion: 3,
    });

    const read = await setSessionAttention(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      unread: false,
      acknowledgedThroughSequence: 5,
      expectedVersion: 3,
    });
    expect(read).toMatchObject({ unread: false, activelyWorking: false, attentionVersion: 4 });

    const active = await setSessionAttention(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      activelyWorking: true,
      expectedVersion: 4,
    });
    expect(active).toMatchObject({ unread: false, activelyWorking: true, attentionVersion: 5 });

    await appendSessionEvents(db, workspace.workspaceId, target.id, [
      { type: "agent.message.completed", payload: { text: "Attention event 6" } },
    ]);
    expect(await getSessionForSubject(db, workspace.workspaceId, target.id, subject)).toMatchObject(
      { unread: true, activelyWorking: true, attentionVersion: 5 },
    );
    expect(
      await getSessionForSubject(db, workspace.workspaceId, target.id, otherSubject),
    ).toMatchObject({ unread: true, activelyWorking: false, attentionVersion: 0 });

    await expect(
      setSessionAttention(db, {
        workspaceId: workspace.workspaceId,
        subjectId: subject,
        sessionId: target.id,
        unread: false,
        expectedVersion: 1,
      }),
    ).rejects.toBeInstanceOf(SessionAttentionVersionConflictError);
  });

  test("completed commentary never marks a read session unread; the next answer does", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const target = await session({ ...workspace, message: "commentary target" });
    const subject = "user:commentary-reader";
    await grantMember(workspace, subject);
    const message = (text: string, messageId: string, phase: "commentary" | "final_answer") => ({
      type: "agent.message.completed" as const,
      payload: { text, messageId, phase },
    });

    await appendSessionEvents(db, workspace.workspaceId, target.id, [
      message("First answer.", "msg_first", "final_answer"),
    ]);
    expect(await getSessionForSubject(db, workspace.workspaceId, target.id, subject)).toMatchObject(
      { unread: true },
    );
    const read = await setSessionAttention(db, {
      workspaceId: workspace.workspaceId,
      subjectId: subject,
      sessionId: target.id,
      unread: false,
      expectedVersion: 0,
    });
    expect(read).toMatchObject({ unread: false });

    // The next turn narrates its progress: activity, not something to read.
    await appendSessionEvents(db, workspace.workspaceId, target.id, [
      message("Checking the deploy logs.", "msg_progress_1", "commentary"),
      message("Still checking the last region.", "msg_progress_2", "commentary"),
    ]);
    expect(await getSessionForSubject(db, workspace.workspaceId, target.id, subject)).toMatchObject(
      { unread: false },
    );

    await appendSessionEvents(db, workspace.workspaceId, target.id, [
      message("Second answer.", "msg_second", "final_answer"),
    ]);
    expect(await getSessionForSubject(db, workspace.workspaceId, target.id, subject)).toMatchObject(
      { unread: true },
    );
  });

  test("a reply to a human message that ends waiting for input marks the session unread", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const target = await session({ ...workspace, message: "status reply target" });
    const subject = "user:status-reader";
    await grantMember(workspace, subject);
    const status = "Two of the ten reviews are done; the rest are still running.";
    let expectedVersion = 0;
    const markRead = async () => {
      const read = await setSessionAttention(db, {
        workspaceId: workspace.workspaceId,
        subjectId: subject,
        sessionId: target.id,
        unread: false,
        expectedVersion,
      });
      expect(read).toMatchObject({ unread: false });
      expectedVersion = read!.attentionVersion;
    };
    const unread = async () =>
      (await getSessionForSubject(db, workspace.workspaceId, target.id, subject))?.unread;

    await appendSessionEvents(db, workspace.workspaceId, target.id, [
      { type: "agent.message.completed", payload: { text: "Started ten reviewers." } },
    ]);
    await markRead();

    // A turn that machine input started narrates and waits again: activity.
    await appendSessionEvents(db, workspace.workspaceId, target.id, [
      {
        type: "agent.message.completed",
        payload: { text: "Three reviews came back.", messageId: "msg_note", phase: "commentary" },
      },
      { type: "turn.completed", payload: { output: "" } },
    ]);
    expect(await unread()).toBe(false);

    // The human asks for status. The answer shares its response with the
    // wait_for_input call, so it streams as commentary and the turn output
    // stays empty; the settlement records the reply for attention.
    await appendSessionEvents(db, workspace.workspaceId, target.id, [
      {
        type: "agent.message.completed",
        payload: { text: status, messageId: "msg_status", phase: "commentary" },
      },
      { type: "turn.completed", payload: { output: "", reply: status } },
    ]);
    expect(await unread()).toBe(true);
  });

  test("archives a root chat and its tree for everyone, with undo only within the window", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const root = await session({ ...workspace, message: "archive root" });
    const child = await session({
      ...workspace,
      message: "archive child",
      parentSessionId: root.id,
    });
    const subject = "user:archive-one";
    const otherSubject = "user:archive-two";
    await grantMember(workspace, subject);
    await grantMember(workspace, otherSubject);

    // A sub-chat is archived with the chat that started it, not on its own.
    expect(
      await archiveChat({ ...workspace, subjectId: subject, sessionId: child.id, archived: true }),
    ).toBeNull();
    const archivedAt = new Date();
    const archived = await archiveChat({
      ...workspace,
      subjectId: subject,
      sessionId: root.id,
      archived: true,
      now: archivedAt,
    });
    expect(archived).toMatchObject({ alreadyArchived: false });
    expect((archived as { sessionIds: string[] }).sessionIds.sort()).toEqual(
      [root.id, child.id].sort(),
    );
    const [marks] = await admin<{ count: number; by: string }[]>`
      select count(*)::int as count, min(archive_requested_by) as by from sessions
      where root_session_id = ${root.id} and archived_at = ${archivedAt}`;
    expect(marks).toEqual({ count: 2, by: subject });
    // Repeating it changes nothing.
    expect(
      await archiveChat({ ...workspace, subjectId: subject, sessionId: root.id, archived: true }),
    ).toMatchObject({ alreadyArchived: true });

    for (const subjectId of [subject, otherSubject]) {
      const activePage = await listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        limit: 20,
      });
      expect([...activePage.pinned, ...activePage.sessions].map((row) => row.id)).not.toContain(
        root.id,
      );
      const activeChildren = await listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        parentSessionId: root.id,
        limit: 20,
      });
      expect(activeChildren.sessions.map((row) => row.id)).not.toContain(child.id);
      const archivedPage = await listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        archivedOnly: true,
        parentSessionId: null,
        limit: 20,
      });
      const row = archivedPage.sessions.find((entry) => entry.id === root.id);
      expect(row).toMatchObject({ archived: true });
    }

    // Undo after the window is refused; within it, the chat is back for everyone.
    await expect(
      archiveChat({
        ...workspace,
        subjectId: subject,
        sessionId: root.id,
        archived: false,
        now: new Date(archivedAt.getTime() + 60_000),
      }),
    ).rejects.toBeInstanceOf(SessionArchiveFinalError);
    expect(
      await archiveChat({
        ...workspace,
        subjectId: otherSubject,
        sessionId: root.id,
        archived: false,
        now: new Date(archivedAt.getTime() + 5_000),
      }),
    ).toBe(true);
    const [cleared] = await admin<{ count: number }[]>`
      select count(*)::int as count from sessions
      where root_session_id = ${root.id} and (archived_at is not null or archive_requested_by is not null)`;
    expect(cleared?.count).toBe(0);
    expect(
      (
        await listSessionsForSubject(db, workspace.workspaceId, {
          subjectId: otherSubject,
          limit: 20,
        })
      ).sessions.map((row) => row.id),
    ).toContain(root.id);
    expect(
      await archiveChat({ ...workspace, subjectId: subject, sessionId: root.id, archived: false }),
    ).toBe(false);
  });

  test("Archive refuses while something keeps the chat live on purpose", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:archive-blocked";
    await grantMember(workspace, subjectId);
    const root = await session({ ...workspace, message: "kept live" });
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set keep_live = true where id = ${root.id}`,
    );
    const refused = archiveChat({ ...workspace, subjectId, sessionId: root.id, archived: true });
    await expect(refused).rejects.toBeInstanceOf(SessionArchiveBlockedError);
    await expect(refused).rejects.toMatchObject({
      blockers: [{ kind: "keep_live", sessionId: root.id }],
      message: expect.stringContaining("Never archive automatically"),
    });
    const [row] = await admin<{ archived_at: Date | null }[]>`
      select archived_at from sessions where id = ${root.id}`;
    expect(row?.archived_at).toBeNull();
  });

  test("sorts bounded root/child/filter pages with archive modes and stable ties", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:sort-modes";
    await grantMember(workspace, subjectId);
    const roots: Awaited<ReturnType<typeof session>>[] = [];
    for (const message of ["sort z", "sort alpha", "sort Alpha", "sort blank"]) {
      roots.push(await session({ ...workspace, message }));
    }
    const children: Awaited<ReturnType<typeof session>>[] = [];
    for (const message of ["sort child z", "sort child a", "sort child A"]) {
      children.push(await session({ ...workspace, message, parentSessionId: roots[0]!.id }));
    }
    const rows = [...roots, ...children];
    const titles = ["Zulu", " alpha ", "ALPHA", "", "Zulu", "alpha", "ALPHA"];
    const setSortFixture = async (
      id: string,
      title: string,
      createdAt: string,
      updatedAt: string,
      writer = db,
    ) => {
      // These are explicit fixture titles, not automatic title candidates. The
      // automatic-title policy cancels the whole UPDATE for an unfenced agent title.
      const persisted = await withWorkspaceSessionActivityRls(
        writer,
        workspace.workspaceId,
        async (scoped) =>
          await scoped.execute<{
            id: string;
            title: string;
            title_source: string;
            created_at: string;
            updated_at: string;
          }>(sql`update sessions
            set title = ${title}, title_source = 'user',
              created_at = ${createdAt}::timestamptz,
              updated_at = ${updatedAt}::timestamptz
            where id = ${id}
            returning id, title, title_source,
              to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at,
              to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at`),
      );
      expect(persisted).toHaveLength(1);
      expect(persisted[0]).toEqual({
        id,
        title,
        title_source: "user",
        created_at: createdAt,
        updated_at: updatedAt,
      });
    };
    for (let index = 0; index < rows.length; index++) {
      await setSortFixture(
        rows[index]!.id,
        titles[index]!,
        "2026-01-01T00:00:00.123456Z",
        "2026-02-01T00:00:00.123456Z",
      );
    }
    await archiveChat({
      workspaceId: workspace.workspaceId,
      subjectId,
      sessionId: roots[0]!.id,
      archived: true,
      expectedVersion: 0,
    });

    const walk = async (
      options: Omit<Parameters<typeof listSessionsForSubject>[2], "subjectId">,
    ) => {
      const ids: string[] = [];
      let cursor: ReturnType<typeof decodeSessionListCursor> = null;
      for (let pageIndex = 0; pageIndex <= rows.length; pageIndex++) {
        const page = await listSessionsForSubject(db, workspace.workspaceId, {
          subjectId,
          limit: 1,
          ...options,
          ...(cursor ? { cursor } : {}),
        });
        expect(page.sessions.length).toBeLessThanOrEqual(1);
        ids.push(...page.sessions.map((row) => row.id));
        if (!page.nextCursor) return ids;
        cursor = decodeSessionListCursor(page.nextCursor);
        expect(cursor).not.toBeNull();
      }
      throw new Error("session pagination did not terminate");
    };
    const nameIds = (indices: number[]) =>
      indices
        .sort((a, b) => {
          const left = titles[a]!.replace(/^ +| +$/g, "").toLowerCase();
          const right = titles[b]!.replace(/^ +| +$/g, "").toLowerCase();
          return left < right ? -1 : left > right ? 1 : rows[a]!.id < rows[b]!.id ? -1 : 1;
        })
        .map((index) => rows[index]!.id);
    expect(await walk({ parentSessionId: null, archiveStatus: "all", sortBy: "name" })).toEqual(
      nameIds([0, 1, 2, 3]),
    );
    expect(await walk({ parentSessionId: null, archiveStatus: "active", sortBy: "name" })).toEqual(
      nameIds([1, 2, 3]),
    );
    expect(
      await walk({ parentSessionId: roots[0]!.id, archiveStatus: "archived", sortBy: "name" }),
    ).toEqual(nameIds([4, 5, 6]));
    expect(
      await walk({ parentSessionId: roots[0]!.id, archiveStatus: "active", sortBy: "name" }),
    ).toEqual([]);
    expect(
      await walk({
        parentSessionId: null,
        archiveStatus: "all",
        sortBy: "name",
        search: "alpha",
        channelId: null,
      }),
    ).toEqual(nameIds([1, 2]));
    const activityOrder = await admin<{ id: string }[]>`select id from sessions
      where workspace_id=${workspace.workspaceId} order by activity_xid desc,updated_at desc,id desc`;
    for (const sortBy of ["createdAt", "updatedAt"] as const) {
      expect(await walk({ parentSessionId: null, archiveStatus: "all", sortBy })).toEqual(
        sortBy === "updatedAt"
          ? activityOrder
              .filter((row) => roots.some((root) => root.id === row.id))
              .map((row) => row.id)
          : roots
              .map((row) => row.id)
              .sort()
              .reverse(),
      );
      expect(
        await walk({ parentSessionId: roots[0]!.id, archiveStatus: "archived", sortBy }),
      ).toEqual(
        sortBy === "updatedAt"
          ? activityOrder
              .filter((row) => children.some((child) => child.id === row.id))
              .map((row) => row.id)
          : children
              .map((row) => row.id)
              .sort()
              .reverse(),
      );
    }
    const first = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId,
      limit: 1,
      sortBy: "name",
      archiveStatus: "all",
    });
    const cursor = decodeSessionListCursor(first.nextCursor!)!;
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        cursor,
        sortBy: "createdAt",
        archiveStatus: "all",
      }),
    ).rejects.toBeInstanceOf(SessionListCursorExpiredError);
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        cursor,
        sortBy: "name",
        archiveStatus: "active",
      }),
    ).rejects.toBeInstanceOf(SessionListCursorError);
    await setSortFixture(
      roots[1]!.id,
      titles[1]!,
      "2026-01-02T00:00:00.123456Z",
      "2026-01-31T00:00:00.123456Z",
    );
    const otherRoots = [roots[0]!.id, roots[2]!.id, roots[3]!.id].sort().reverse();
    expect(
      await walk({ parentSessionId: null, archiveStatus: "all", sortBy: "createdAt" }),
    ).toEqual([roots[1]!.id, ...otherRoots]);
    expect(
      await walk({ parentSessionId: null, archiveStatus: "all", sortBy: "updatedAt" }),
    ).toEqual([
      roots[1]!.id,
      ...activityOrder.filter((row) => otherRoots.includes(row.id)).map((row) => row.id),
    ]);
    // Oppose id ordering with timestamps inside the same millisecond. Both the
    // cursor and public selected date field must retain all six fractional digits.
    const orderedIds = roots.map((row) => row.id).sort();
    const timestamps = [456, 455, 454, 453].map(
      (fraction) => `2026-03-01T00:00:00.123${fraction}Z`,
    );
    // A shared transaction makes xid equal so this specifically probes the
    // exact timestamp tie-break rather than transaction allocation order.
    await withWorkspaceSessionActivityRls(db, workspace.workspaceId, async (writer) => {
      for (let index = 0; index < orderedIds.length; index++) {
        const id = orderedIds[index]!;
        await setSortFixture(
          id,
          titles[rows.findIndex((row) => row.id === id)]!,
          timestamps[index]!,
          timestamps[index]!,
          writer,
        );
      }
    });
    for (const sortBy of ["createdAt", "updatedAt"] as const) {
      expect(await walk({ parentSessionId: null, archiveStatus: "all", sortBy })).toEqual(
        orderedIds,
      );
      for (const materializeSnapshot of [true, false]) {
        const page = await listSessionsForSubject(db, workspace.workspaceId, {
          subjectId,
          parentSessionId: null,
          archiveStatus: "all",
          sortBy,
          limit: 4,
          materializeSnapshot,
        });
        expect(page.sessions.map((row) => row.id)).toEqual(orderedIds);
        expect(page.sessions.map((row) => row[sortBy])).toEqual(timestamps);
      }
      const firstDatePage = await listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        parentSessionId: null,
        archiveStatus: "all",
        sortBy,
        limit: 1,
      });
      const continuation = decodeSessionListCursor(firstDatePage.nextCursor!);
      expect(continuation).toMatchObject({ sortAt: timestamps[0] });
      expect(firstDatePage.sessions[0]![sortBy]).toBe(timestamps[0]!);
      const second = await listSessionsForSubject(db, workspace.workspaceId, {
        subjectId,
        parentSessionId: null,
        archiveStatus: "all",
        sortBy,
        limit: 1,
        cursor: continuation!,
      });
      expect(second.sessions[0]![sortBy]).toBe(timestamps[1]!);
    }
  }, 60_000);

  test("pages archives by root archive time with exact ties, the same for every member", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:archive-order";
    const otherSubject = "user:archive-order-other";
    await grantMember(workspace, subjectId);
    await grantMember(workspace, otherSubject);
    const roots = await Promise.all(
      [0, 1, 2].map((index) => session({ ...workspace, message: `archive order ${index}` })),
    );
    for (const root of roots) {
      await archiveChat({ ...workspace, subjectId, sessionId: root.id, archived: true });
    }
    await admin`update sessions set archived_at = case id
      when ${roots[0]!.id} then '2026-01-01T00:00:00.123455Z'::timestamptz
      else '2026-01-01T00:00:00.123456Z'::timestamptz end
      where workspace_id = ${workspace.workspaceId}`;
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set updated_at = case id
      when ${roots[0]!.id} then '2026-02-03'::timestamptz
      when ${roots[1]!.id} then '2026-02-02'::timestamptz
      else '2026-02-01'::timestamptz end where workspace_id = ${workspace.workspaceId}`,
    );
    const expected = [roots[1]!.id, roots[2]!.id].sort().reverse().concat(roots[0]!.id);
    const options = { subjectId, archivedOnly: true, parentSessionId: null, limit: 1 };
    const first = await listSessionsForSubject(db, workspace.workspaceId, options);
    expect(first.sessions.map((row) => row.id)).toEqual(expected.slice(0, 1));
    const cursor = decodeSessionListCursor(first.nextCursor!);
    expect(cursor).toMatchObject({ sortBy: "archivedAt", sortAt: "2026-01-01T00:00:00.123456Z" });
    const second = await listSessionsForSubject(db, workspace.workspaceId, {
      ...options,
      cursor: cursor!,
    });
    const third = await listSessionsForSubject(db, workspace.workspaceId, {
      ...options,
      cursor: decodeSessionListCursor(second.nextCursor!)!,
    });
    expect([...first.sessions, ...second.sessions, ...third.sessions].map((row) => row.id)).toEqual(
      expected,
    );
    expect(third.nextCursor).toBeNull();
    expect(
      [...first.sessions, ...second.sessions, ...third.sessions].map((row) => row.archivedAt),
    ).toEqual([
      "2026-01-01T00:00:00.123456Z",
      "2026-01-01T00:00:00.123456Z",
      "2026-01-01T00:00:00.123455Z",
    ]);
    const unpaged = await listSessionsForSubject(db, workspace.workspaceId, {
      ...options,
      limit: 3,
      materializeSnapshot: false,
    });
    expect(unpaged.sessions.map((row) => row.id)).toEqual(expected);
    expect(unpaged.sessions.map((row) => row.archivedAt)).toEqual([
      "2026-01-01T00:00:00.123456Z",
      "2026-01-01T00:00:00.123456Z",
      "2026-01-01T00:00:00.123455Z",
    ]);
    // A narrowed continuation grant must filter out the tied middle row before
    // applying the page limit, without leaking it or returning a short page.
    const narrowed = await listSessionsForSubject(db, workspace.workspaceId, {
      ...options,
      cursor: cursor!,
      authorizationScope: { kind: "scoped", rootSessionIds: [roots[0]!.id], sessionIds: [] },
    });
    expect(narrowed.sessions.map((row) => row.id)).toEqual([roots[0]!.id]);
    expect(narrowed.nextCursor).toBeNull();
    const active = await listSessionsForSubject(db, workspace.workspaceId, {
      subjectId: otherSubject,
      parentSessionId: null,
      limit: 3,
    });
    expect(active.sessions).toEqual([]);
    expect(
      (
        await listSessionsForSubject(db, workspace.workspaceId, {
          ...options,
          limit: 3,
          subjectId: otherSubject,
        })
      ).sessions.map((row) => row.id),
    ).toEqual(expected);

    const envelope = JSON.parse(Buffer.from(first.nextCursor!, "base64url").toString("utf8"));
    expect(envelope.version).toBe(4);
    for (const version of [undefined, 2]) {
      const legacy = decodeSessionListCursor(
        Buffer.from(JSON.stringify({ ...envelope, version })).toString("base64url"),
      );
      expect(legacy).not.toBeNull();
      await expect(
        listSessionsForSubject(db, workspace.workspaceId, { ...options, cursor: legacy! }),
      ).rejects.toBeInstanceOf(SessionListCursorExpiredError);
    }
    // A v2 replica treats the unknown v3 version as this reserved snapshot.
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        ...options,
        cursor: {
          kind: "snapshot",
          snapshotId: envelope.snapshotId,
          offset: 0,
          parentSessionFilter: "null",
          search: null,
          archiveMode: "archived",
        },
      }),
    ).rejects.toBeInstanceOf(SessionListCursorExpiredError);
    expect(
      decodeSessionListCursor(
        Buffer.from(JSON.stringify({ ...envelope, archiveMode: "active" })).toString("base64url"),
      ),
    ).toBeNull();
    await expect(
      listSessionsForSubject(db, workspace.workspaceId, {
        ...options,
        search: "different",
        cursor: cursor!,
      }),
    ).rejects.toBeInstanceOf(SessionListCursorError);

    // Long past its undo window: final.
    await expect(
      archiveChat({ ...workspace, subjectId, sessionId: roots[0]!.id, archived: false }),
    ).rejects.toBeInstanceOf(SessionArchiveFinalError);
  }, 60_000);

  test("archived child pages inherit root timestamps without child personal state", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:archive-child-order";
    await grantMember(workspace, subjectId);
    const root = await session({ ...workspace, message: "archived root" });
    const children = await Promise.all(
      [0, 1].map((index) =>
        session({
          ...workspace,
          parentSessionId: root.id,
          message: `archived child ${index}`,
        }),
      ),
    );
    const expected = children
      .map((row) => row.id)
      .sort()
      .reverse();
    await executeSessionActivity(
      workspace.workspaceId,
      sql`update sessions set updated_at = case id
      when ${expected[0]} then '2026-01-01'::timestamptz else '2026-02-01'::timestamptz end
      where parent_session_id = ${root.id}`,
    );
    await archiveChat({ ...workspace, subjectId, sessionId: root.id, archived: true });
    const options = { subjectId, archivedOnly: true, parentSessionId: root.id, limit: 1 };
    const first = await listSessionsForSubject(db, workspace.workspaceId, options);
    const second = await listSessionsForSubject(db, workspace.workspaceId, {
      ...options,
      cursor: decodeSessionListCursor(first.nextCursor!)!,
    });
    expect([...first.sessions, ...second.sessions].map((row) => row.id)).toEqual(expected);
    expect(second.nextCursor).toBeNull();
    expect(
      (
        await listSessionsForSubject(db, workspace.workspaceId, {
          ...options,
          archivedOnly: false,
        })
      ).sessions,
    ).toEqual([]);
  }, 60_000);

  test("serves concurrent first pages from the same bounded revision keyset", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:concurrent-list-readers";
    await grantMember(workspace, subjectId);
    await executeSessionActivity(
      workspace.workspaceId,
      sql`
      insert into sessions (
        id, account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode,
        sandbox_backend, sandbox_group_id, tool_policy
      )
      select generated.id, ${workspace.accountId}, ${workspace.workspaceId},
        'bounded concurrent session ' || generated.ordinality,
        'test-model', 'medium', 'standard', 'none', generated.id,
        jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null)
      from (
        select gen_random_uuid() as id, ordinality
        from generate_series(1, 128) with ordinality
      ) generated`,
    );

    const pages = await Promise.all(
      Array.from({ length: 16 }, () =>
        listSessionsForSubject(db, workspace.workspaceId, {
          subjectId,
          limit: 1,
        }),
      ),
    );
    const cursors = pages.map((page) => decodeSessionListCursor(page.nextCursor!));
    expect(cursors.every((cursor) => cursor !== null)).toBe(true);
    expect(cursors.every((cursor) => cursor?.kind === "keyset")).toBe(true);
    expect(new Set(cursors.map((cursor) => JSON.stringify(cursor))).size).toBe(1);
    expect(new Set(pages.map((page) => page.sessions[0]?.id)).size).toBe(1);
    const [count] = await admin<{ count: number }[]>`
      select count(*)::int as count
      from session_list_snapshots
      where workspace_id = ${workspace.workspaceId}
        and subject_id = ${subjectId}`;
    expect(count?.count).toBe(0);
  }, 60_000);

  test("paginates more than 5,000 sessions without materializing their ids", async () => {
    if (!available) return;
    const oversized = await freshWorkspace();
    const oversizedSubject = "user:oversized-list";
    await grantMember(oversized, oversizedSubject);
    await executeSessionActivity(
      oversized.workspaceId,
      sql`
      insert into sessions (
        id, account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode,
        sandbox_backend, sandbox_group_id, tool_policy
      )
      select generated.id, ${oversized.accountId}, ${oversized.workspaceId},
        'oversized session ' || generated.ordinality,
        'test-model', 'medium', 'standard', 'none', generated.id,
        jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null)
      from (
        select gen_random_uuid() as id, ordinality
        from generate_series(1, 5001) with ordinality
      ) generated`,
    );
    const first = await listSessionsForSubject(db, oversized.workspaceId, {
      subjectId: oversizedSubject,
      limit: 50,
    });
    expect(first.sessions).toHaveLength(50);
    expect(first.nextCursor).toBeTruthy();
    const cursor = decodeSessionListCursor(first.nextCursor!);
    expect(cursor?.kind).toBe("keyset");
    const second = await listSessionsForSubject(db, oversized.workspaceId, {
      subjectId: oversizedSubject,
      limit: 50,
      cursor: cursor!,
    });
    expect(second.sessions).toHaveLength(50);
    expect(new Set([...first.sessions, ...second.sessions].map((row) => row.id)).size).toBe(100);
    const [oversizedCount] = await admin<{ count: number }[]>`
      select count(*)::int as count from session_list_snapshots
      where workspace_id = ${oversized.workspaceId} and subject_id = ${oversizedSubject}`;
    expect(oversizedCount?.count).toBe(0);
  }, 60_000);

  test("keeps independent search cursors without server-side snapshot state", async () => {
    if (!available) return;
    const quota = await freshWorkspace();
    const quotaSubject = "user:snapshot-quota";
    const retainedSubject = "user:snapshot-quota-retained";
    await grantMember(quota, quotaSubject);
    await grantMember(quota, retainedSubject);
    await executeSessionActivity(
      quota.workspaceId,
      sql`
      insert into sessions (
        id, account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode,
        sandbox_backend, sandbox_group_id, tool_policy
      )
      select generated.id, ${quota.accountId}, ${quota.workspaceId},
        'snapshot query-' || lpad(((generated.ordinality - 1) / 2)::text, 2, '0'),
        'test-model', 'medium', 'standard', 'none', generated.id,
        jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null)
      from (
        select gen_random_uuid() as id, ordinality
        from generate_series(1, 68) with ordinality
      ) generated`,
    );

    const retainedPage = await listSessionsForSubject(db, quota.workspaceId, {
      subjectId: retainedSubject,
      search: "snapshot query-00",
      limit: 1,
    });
    const retainedCursor = decodeSessionListCursor(retainedPage.nextCursor!);
    expect(retainedCursor).not.toBeNull();

    const searchCursors = [];
    for (let index = 0; index < 34; index += 1) {
      const search = `snapshot query-${String(index).padStart(2, "0")}`;
      const page = await listSessionsForSubject(db, quota.workspaceId, {
        subjectId: quotaSubject,
        search,
        limit: 1,
      });
      expect(page.sessions).toHaveLength(1);
      const cursor = decodeSessionListCursor(page.nextCursor!);
      expect(cursor?.kind).toBe("keyset");
      searchCursors.push(cursor!);
    }

    // Clearing search creates another first page instead of reproducing the
    // production 429/empty-state trap.
    const cleared = await listSessionsForSubject(db, quota.workspaceId, {
      subjectId: quotaSubject,
      limit: 1,
    });
    const clearedCursor = decodeSessionListCursor(cleared.nextCursor!);
    expect(cleared.sessions).toHaveLength(1);
    expect(clearedCursor).not.toBeNull();
    const clearedContinuation = await listSessionsForSubject(db, quota.workspaceId, {
      subjectId: quotaSubject,
      cursor: clearedCursor!,
      limit: 1,
    });
    expect(clearedContinuation.sessions).toHaveLength(1);
    expect(clearedContinuation.sessions[0]!.id).not.toBe(cleared.sessions[0]!.id);

    const [count] = await admin<{ count: number }[]>`
      select count(*)::int as count
      from session_list_snapshots
      where workspace_id = ${quota.workspaceId}`;
    expect(count?.count).toBe(0);

    // Cursors are self-contained, subject-filtered keysets. Creating many
    // searches cannot evict the oldest cursor or another subject's cursor.
    await expect(
      listSessionsForSubject(db, quota.workspaceId, {
        subjectId: quotaSubject,
        search: "snapshot query-00",
        cursor: searchCursors[0]!,
        limit: 1,
      }),
    ).resolves.toMatchObject({ sessions: [{ initialMessage: "snapshot query-00" }] });
    await expect(
      listSessionsForSubject(db, quota.workspaceId, {
        subjectId: retainedSubject,
        search: "snapshot query-00",
        cursor: retainedCursor!,
        limit: 1,
      }),
    ).resolves.toMatchObject({ sessions: [{ initialMessage: "snapshot query-00" }] });
  }, 60_000);

  test("rejects a stale pin mutation after removal wins the personal-state fence", async () => {
    if (!available || !shared) return;
    const workspace = await freshWorkspace();
    const foreign = await freshWorkspace();
    const subjectId = "user:pin-removal-first";
    const retainedSubject = "user:pin-removal-retained";
    await grantMember(workspace, subjectId);
    await grantMember(workspace, retainedSubject);
    await grantMember(foreign, subjectId);
    const target = await session({ ...workspace, message: "pin removal-first target" });
    const retainedTarget = await session({ ...workspace, message: "pin retained target" });
    const foreignTarget = await session({ ...foreign, message: "pin foreign target" });
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: retainedSubject,
      sessionId: retainedTarget.id,
      pinned: true,
    });
    await setSessionPin(db, {
      workspaceId: foreign.workspaceId,
      subjectId,
      sessionId: foreignTarget.id,
      pinned: true,
    });

    const barrier = postgres(shared.adminUrl, { max: 1 });
    const removalClient = createDb(shared.appUrl, { max: 1 });
    const pinClient = createDb(shared.appUrl, { max: 1 });
    const barrierClass = 81326029;
    const removalLock = 1;
    const triggerFunction = "sessionpin_test_pin_removal_first_barrier";
    const triggerName = "sessionpin_test_pin_removal_first_membership_barrier";
    let removalPromise: Promise<boolean> | null = null;
    let pinPromise: Promise<Awaited<ReturnType<typeof setSessionPin>>> | null = null;
    try {
      await barrier.unsafe(`
        create function ${triggerFunction}() returns trigger
        language plpgsql as $$
        begin
          perform pg_advisory_xact_lock(${barrierClass}, ${removalLock});
          return old;
        end
        $$;
        create trigger ${triggerName}
          before delete on workspace_memberships
          for each row when (
            old.workspace_id = '${workspace.workspaceId}'::uuid
            and old.subject_id = '${subjectId}'
          ) execute function ${triggerFunction}();
      `);
      await barrier`select pg_advisory_lock(${barrierClass}, ${removalLock})`;

      removalPromise = removeMemberAsAdmin(removalClient.db, workspace, subjectId);
      await waitForAdvisoryWait(admin, barrierClass, removalLock);

      // The API grant is intentionally stale: the pin transaction must wait on
      // the same membership row rather than recreate a pin after removal.
      pinPromise = setSessionPin(pinClient.db, {
        workspaceId: workspace.workspaceId,
        subjectId,
        sessionId: target.id,
        pinned: true,
      });
      await waitForDatabaseQueryWait(admin, "pg_advisory_xact_lock");

      await barrier`select pg_advisory_unlock(${barrierClass}, ${removalLock})`;
      expect(await removalPromise).toBe(true);
      await expect(pinPromise).rejects.toBeInstanceOf(SessionPinAccessError);

      const [counts] = await admin<
        {
          memberships: number;
          removedPins: number;
          retainedPins: number;
          foreignPins: number;
          orphans: number;
        }[]
      >`
        select
          (select count(*)::int from workspace_memberships
            where workspace_id = ${workspace.workspaceId} and subject_id = ${subjectId}) as memberships,
          (select count(*)::int from session_pins
            where workspace_id = ${workspace.workspaceId} and subject_id = ${subjectId}) as "removedPins",
          (select count(*)::int from session_pins
            where workspace_id = ${workspace.workspaceId} and subject_id = ${retainedSubject}) as "retainedPins",
          (select count(*)::int from session_pins
            where workspace_id = ${foreign.workspaceId} and subject_id = ${subjectId}) as "foreignPins",
          (select count(*)::int
            from session_pins pin
            left join workspace_memberships membership
              on membership.workspace_id = pin.workspace_id
             and membership.subject_id = pin.subject_id
            where pin.workspace_id = ${workspace.workspaceId}
              and membership.id is null) as orphans`;
      expect(counts).toEqual({
        memberships: 0,
        removedPins: 0,
        retainedPins: 1,
        foreignPins: 1,
        orphans: 0,
      });
    } finally {
      await barrier`select pg_advisory_unlock_all()`.catch(() => undefined);
      await barrier
        .unsafe(`
        drop trigger if exists ${triggerName} on workspace_memberships;
        drop function if exists ${triggerFunction}();
      `)
        .catch(() => undefined);
      await barrier.end().catch(() => undefined);
      await Promise.allSettled([pinPromise, removalPromise].filter(Boolean));
      await pinClient.close().catch(() => undefined);
      await removalClient.close().catch(() => undefined);
    }
  }, 60_000);

  test("lets removal clean a pin committed while it waits on the personal-state fence", async () => {
    if (!available || !shared) return;
    const workspace = await freshWorkspace();
    const subjectId = "user:pin-mutation-first";
    await grantMember(workspace, subjectId);
    const target = await session({ ...workspace, message: "pin mutation-first target" });

    const barrier = postgres(shared.adminUrl, { max: 1 });
    const removalClient = createDb(shared.appUrl, { max: 1 });
    const pinClient = createDb(shared.appUrl, { max: 1 });
    const barrierClass = 81326030;
    const pinInsertLock = 1;
    const triggerFunction = "sessionpin_test_pin_mutation_first_barrier";
    const triggerName = "sessionpin_test_pin_mutation_first_insert_barrier";
    let removalPromise: Promise<boolean> | null = null;
    let pinPromise: Promise<Awaited<ReturnType<typeof setSessionPin>>> | null = null;
    try {
      await barrier.unsafe(`
        create function ${triggerFunction}() returns trigger
        language plpgsql as $$
        begin
          perform pg_advisory_xact_lock(${barrierClass}, ${pinInsertLock});
          return new;
        end
        $$;
        create trigger ${triggerName}
          before insert on session_pins
          for each row when (
            new.workspace_id = '${workspace.workspaceId}'::uuid
            and new.subject_id = '${subjectId}'
          ) execute function ${triggerFunction}();
      `);
      await barrier`select pg_advisory_lock(${barrierClass}, ${pinInsertLock})`;

      pinPromise = setSessionPin(pinClient.db, {
        workspaceId: workspace.workspaceId,
        subjectId,
        sessionId: target.id,
        pinned: true,
      });
      await waitForAdvisoryWait(admin, barrierClass, pinInsertLock);

      // Pin mutation owns membership first; removal waits, then cleans the
      // committed pin after the insert barrier is released.
      removalPromise = removeMemberAsAdmin(removalClient.db, workspace, subjectId);
      await waitForDatabaseQueryWait(admin, "pg_advisory_xact_lock");

      await barrier`select pg_advisory_unlock(${barrierClass}, ${pinInsertLock})`;
      expect(await pinPromise).not.toBeNull();
      expect(await removalPromise).toBe(true);

      const [counts] = await admin<{ memberships: number; pins: number; orphans: number }[]>`
        select
          (select count(*)::int from workspace_memberships
            where workspace_id = ${workspace.workspaceId} and subject_id = ${subjectId}) as memberships,
          (select count(*)::int from session_pins
            where workspace_id = ${workspace.workspaceId} and subject_id = ${subjectId}) as pins,
          (select count(*)::int
            from session_pins pin
            left join workspace_memberships membership
              on membership.workspace_id = pin.workspace_id
             and membership.subject_id = pin.subject_id
            where pin.workspace_id = ${workspace.workspaceId}
              and membership.id is null) as orphans`;
      expect(counts).toEqual({ memberships: 0, pins: 0, orphans: 0 });
    } finally {
      await barrier`select pg_advisory_unlock_all()`.catch(() => undefined);
      await barrier
        .unsafe(`
        drop trigger if exists ${triggerName} on session_pins;
        drop function if exists ${triggerFunction}();
      `)
        .catch(() => undefined);
      await barrier.end().catch(() => undefined);
      await Promise.allSettled([pinPromise, removalPromise].filter(Boolean));
      await pinClient.close().catch(() => undefined);
      await removalClient.close().catch(() => undefined);
    }
  }, 60_000);

  test("returns no cross-workspace target and cascades a deleted session's pins", async () => {
    if (!available) return;
    const workspace = await freshWorkspace();
    const foreign = await freshWorkspace();
    await grantMember(workspace, "user:one");
    await grantMember(foreign, "user:one");
    const target = await session({ ...workspace, message: "delete pin target" });
    await setSessionPin(db, {
      workspaceId: workspace.workspaceId,
      subjectId: "user:one",
      sessionId: target.id,
      pinned: true,
    });
    expect(
      await setSessionPin(db, {
        workspaceId: foreign.workspaceId,
        subjectId: "user:one",
        sessionId: target.id,
        pinned: true,
      }),
    ).toBeNull();
    let malformedError: unknown;
    try {
      await admin`
        insert into session_pins
          (account_id, workspace_id, subject_id, session_id, pinned, pinned_at)
        values
          (${foreign.accountId}, ${workspace.workspaceId}, 'malformed:account', ${target.id}, true, now())`;
    } catch (error) {
      malformedError = error;
    }
    expect(malformedError).toBeDefined();
    await admin`delete from sessions where id = ${target.id}`;
    const pins = await admin<{ count: number }[]>`
      select count(*)::int as count from session_pins where session_id = ${target.id}`;
    expect(pins[0]!.count).toBe(0);
    const invisible = await withWorkspaceRls(
      db,
      foreign.workspaceId,
      async (scoped) =>
        await scoped.execute(
          sql`select id from session_pins where workspace_id = ${workspace.workspaceId}`,
        ),
    );
    expect(invisible).toEqual([]);
    expect(await getSessionForSubject(db, workspace.workspaceId, target.id, "user:one")).toBeNull();
  }, 60_000);

  // A turn claim acknowledging a consumed child lifecycle notice creates
  // `session_pins` rows without holding the personal-state fence these three
  // mutations take, so each of them can now find a row where its own read saw
  // none. That row is deliberately pin-neutral and archive-neutral (the exact
  // absent-row projection), so the conflict path must be the same transition the
  // insert performs. Seeding the row with the admin handle is the only way to
  // reach these branches deterministically.
  describe("acknowledgment row created outside the personal-state fence", () => {
    /**
     * Reproduce the exact race: hold the mutation inside a BEFORE INSERT barrier
     * so its own read has already seen no row, insert the acknowledgment row the
     * way a turn claim does (no personal-state fence, so nothing blocks it),
     * then release. The mutation's insert therefore lands on the conflict path.
     *
     * The barrier's WHEN clause matches only the mutation's own insert shape, so
     * the acknowledgment insert passes straight through it.
     */
    async function raceAcknowledgmentAgainstMutation<T>(
      workspace: { accountId: string; workspaceId: string },
      options: {
        subjectId: string;
        sessionId: string;
        acknowledgedSequence: number;
        barrierObjectId: number;
        insertPredicate: string;
        mutate: (handle: Database) => Promise<T>;
      },
    ): Promise<T> {
      const barrier = postgres(shared!.adminUrl, { max: 1 });
      const mutationClient = createDb(shared!.appUrl, { max: 1 });
      const barrierClass = 81326031;
      const triggerFunction = `sessionpin_test_ack_race_${options.barrierObjectId}`;
      const triggerName = `sessionpin_test_ack_race_trigger_${options.barrierObjectId}`;
      let mutationPromise: Promise<T> | null = null;
      try {
        await barrier.unsafe(`
          create function ${triggerFunction}() returns trigger
          language plpgsql as $$
          begin
            perform pg_advisory_xact_lock(${barrierClass}, ${options.barrierObjectId});
            return new;
          end
          $$;
          create trigger ${triggerName}
            before insert on session_pins
            for each row when (
              new.workspace_id = '${workspace.workspaceId}'::uuid
              and new.subject_id = '${options.subjectId}'
              and ${options.insertPredicate}
            ) execute function ${triggerFunction}();
        `);
        await barrier`select pg_advisory_lock(${barrierClass}, ${options.barrierObjectId})`;

        mutationPromise = options.mutate(mutationClient.db);
        await waitForAdvisoryWait(admin, barrierClass, options.barrierObjectId);

        // The claim path takes no personal-state fence, so this lands while the
        // mutation is parked mid-transaction with a stale absent-row read.
        await admin`
          insert into session_pins
            (account_id, workspace_id, subject_id, session_id, pinned, pinned_at, version,
             acknowledged_sequence, actively_working, attention_version, archived, archived_at,
             archive_version)
          values
            (${workspace.accountId}, ${workspace.workspaceId}, ${options.subjectId},
             ${options.sessionId}, false, null, 0, ${options.acknowledgedSequence}, false, 0,
             false, null, 0)`;

        await barrier`select pg_advisory_unlock(${barrierClass}, ${options.barrierObjectId})`;
        return await mutationPromise;
      } finally {
        await barrier`select pg_advisory_unlock_all()`.catch(() => undefined);
        await mutationPromise?.catch(() => undefined);
        await barrier
          .unsafe(`
            drop trigger if exists ${triggerName} on session_pins;
            drop function if exists ${triggerFunction}();
          `)
          .catch(() => undefined);
        await barrier.end().catch(() => undefined);
        await mutationClient.close().catch(() => undefined);
      }
    }

    test("setSessionPin lands on the conflict path and preserves the read fence", async () => {
      if (!available || !shared) return;
      const workspace = await freshWorkspace();
      const subjectId = "user:ack-then-pin";
      await grantMember(workspace, subjectId);
      const target = await session({ ...workspace, message: "child work" });

      const pinned = await raceAcknowledgmentAgainstMutation(workspace, {
        subjectId,
        sessionId: target.id,
        acknowledgedSequence: 4,
        barrierObjectId: 11,
        insertPredicate: "new.pinned",
        mutate: (handle) =>
          setSessionPin(handle, {
            workspaceId: workspace.workspaceId,
            subjectId,
            sessionId: target.id,
            pinned: true,
            // The acknowledgment row is pin-neutral, so the absent-row
            // projection this client held is still the truthful revision.
            expectedVersion: 0,
          }),
      });
      expect(pinned?.pinned).toBe(true);
      expect(pinned?.pinVersion).toBe(1);
      const [row] = await admin<
        { acknowledged_sequence: number; attention_version: number; pinned: boolean }[]
      >`
        select acknowledged_sequence, attention_version, pinned from session_pins
        where subject_id = ${subjectId} and session_id = ${target.id}`;
      expect(row).toMatchObject({ pinned: true, acknowledged_sequence: 4, attention_version: 0 });
    }, 60_000);

    test("setSessionAttention lands on the conflict path without regressing the fence", async () => {
      if (!available || !shared) return;
      const workspace = await freshWorkspace();
      const subjectId = "user:ack-then-attention";
      await grantMember(workspace, subjectId);
      const target = await session({ ...workspace, message: "child work" });

      const marked = await raceAcknowledgmentAgainstMutation(workspace, {
        subjectId,
        sessionId: target.id,
        // Ahead of anything this mutation could acknowledge.
        acknowledgedSequence: 9_000,
        barrierObjectId: 12,
        insertPredicate: "new.attention_version = 1",
        mutate: (handle) =>
          setSessionAttention(handle, {
            workspaceId: workspace.workspaceId,
            subjectId,
            sessionId: target.id,
            activelyWorking: true,
            expectedVersion: 0,
          }),
      });
      expect(marked?.activelyWorking).toBe(true);
      const [row] = await admin<{ acknowledged_sequence: number }[]>`
        select acknowledged_sequence from session_pins
        where subject_id = ${subjectId} and session_id = ${target.id}`;
      expect(row?.acknowledged_sequence).toBe(9_000);
    }, 60_000);
  });
});
