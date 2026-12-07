import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createChannel,
  createDb,
  createSession,
  getSessionForSubject,
  listSessionDiscoverySummaries,
  listSessionsForSubject,
  setSessionChannel,
  updateSessionTitle,
} from "../src/index";
import { readInsightsResponseCacheFence } from "../src/insights-unified";
import { submitTestHumanPrompt } from "../../../test/integration/helpers/session-control";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-activity-event-cursor");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 300_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture() {
  const id = crypto.randomUUID(),
    subjectId = `subject-${id}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Cursor activity",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Cursor activity",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  return { ...grant, workspaceId: grant.workspaceId!, subjectId };
}
type Scope = Awaited<ReturnType<typeof fixture>>;
async function session(scope: Scope, initialMessage = "Cursor activity") {
  return createSession(client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    initialMessage,
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
}
async function activity(sessionId: string) {
  const [row] = await shared.admin`select s.updated_at session_at, s.activity_xid::text session_xid,
      c.activity_at cursor_at, c.activity_xid::text cursor_xid
    from sessions s join session_event_cursors c on c.session_id = s.id where s.id = ${sessionId}`;
  if (!row) throw new Error("Missing session event cursor");
  return row as { session_at: Date; session_xid: string; cursor_at: Date; cursor_xid: string };
}
async function expectParity(sessionId: string) {
  const row = await activity(sessionId);
  expect(row.cursor_xid).not.toBeNull();
  expect(row.cursor_xid).toBe(row.session_xid);
  expect(row.cursor_at?.getTime()).toBe(row.session_at.getTime());
  return row;
}

describe("session activity carried by the event cursor", () => {
  test("event appends stamp only the cursor; session writes mirror their activity to it", async () => {
    const scope = await fixture();
    const created = await session(scope);
    const initial = await expectParity(created.id);

    await appendSessionEvents(client.db, scope.workspaceId, created.id, [
      { type: "session.title_set", payload: { title: "Event title", source: "agent" } },
    ]);
    // 1878: the append advances the cursor's activity and leaves the session
    // row's own last-change time alone.
    const appended = await activity(created.id);
    expect(appended.cursor_xid).not.toBe(initial.cursor_xid);
    expect(appended.cursor_at.getTime()).toBeGreaterThanOrEqual(initial.cursor_at.getTime());
    expect(appended.session_xid).toBe(initial.session_xid);
    expect(appended.session_at.getTime()).toBe(initial.session_at.getTime());

    await updateSessionTitle(client.db, {
      workspaceId: scope.workspaceId,
      sessionId: created.id,
      title: "Direct title",
      source: "user",
    });
    const titled = await expectParity(created.id);
    expect(titled.cursor_xid).not.toBe(appended.cursor_xid);

    const channel = await createChannel(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      name: `Project ${crypto.randomUUID()}`,
    });
    expect(
      await setSessionChannel(client.db, {
        workspaceId: scope.workspaceId,
        sessionId: created.id,
        channelId: channel.id,
      }),
    ).toBe(true);
    await expectParity(created.id);
  }, 60_000);

  test("owner-context writers that bypass the session RLS policy keep parity", async () => {
    const scope = await fixture();
    const created = await session(scope, "exact input");
    await submitTestHumanPrompt(client.db, {
      ...scope,
      sessionId: created.id,
      text: "exact prompt",
      resources: [],
      tools: [],
      reasoningEffortFallback: "medium",
    });
    await expectParity(created.id);
    const claim = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId: created.id,
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      workflowId: `session-${created.id}`,
      workflowRunId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("claimed");
    await expectParity(created.id);
  }, 60_000);

  test("list, detail, filters, discovery and the insights fence read activity from the cursor", async () => {
    const scope = await fixture();
    const a = await session(scope, "First");
    const b = await session(scope, "Second");
    const fenceBefore = await readInsightsResponseCacheFence(client.db, scope);
    // Only the cursor moves: a reader still ordering or filtering on the
    // per-event sessions columns would keep b first and hide a from the filter.
    const [moved] = await shared.admin`update session_event_cursors
      set activity_at = now() + interval '1 hour', activity_xid = pg_current_xact_id()
      where session_id = ${a.id} returning activity_at`;
    const activityAt = (moved as { activity_at: Date }).activity_at;

    const page = await listSessionsForSubject(client.db, scope.workspaceId, {
      subjectId: scope.subjectId,
      limit: 10,
    });
    expect(page.sessions.map((row) => row.id)).toEqual([a.id, b.id]);
    expect(new Date(page.sessions[0]!.updatedAt).getTime()).toBe(activityAt.getTime());

    const detail = await getSessionForSubject(client.db, scope.workspaceId, a.id, scope.subjectId);
    expect(new Date(detail!.updatedAt).getTime()).toBe(activityAt.getTime());

    const filtered = await listSessionsForSubject(client.db, scope.workspaceId, {
      subjectId: scope.subjectId,
      limit: 10,
      updatedFrom: new Date(activityAt.getTime() - 60_000),
    });
    expect(filtered.sessions.map((row) => row.id)).toEqual([a.id]);

    const discovery = await listSessionDiscoverySummaries(client.db, scope.workspaceId, {
      limit: 10,
      orderBy: "updatedAt",
      includeLastMessage: false,
      includeWorkDiscovery: false,
    });
    expect(discovery.sessions.map((row) => row.id)).toEqual([a.id, b.id]);

    const fenceAfter = await readInsightsResponseCacheFence(client.db, scope);
    expect(fenceBefore).not.toBeNull();
    expect(fenceAfter).not.toBeNull();
    expect(fenceAfter).not.toBe(fenceBefore);
  }, 60_000);
});
