import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  createDb,
  createSession,
  getSession,
  listSessionsForSubject,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-event-append-pure");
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
    accountName: "Pure append",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Pure append",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  return { ...grant, workspaceId: grant.workspaceId!, subjectId };
}
type Scope = Awaited<ReturnType<typeof fixture>>;
async function session(scope: Scope, initialMessage = "Pure append") {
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
async function rowVersion(sessionId: string) {
  const [row] = await shared.admin<
    Array<{ xmin: string; ctid: string; cursor_sequence: number; cursor_xid: string }>
  >`select s.xmin::text xmin, s.ctid::text ctid, c.last_sequence cursor_sequence,
      c.activity_xid::text cursor_xid
    from sessions s join session_event_cursors c on c.session_id = s.id where s.id = ${sessionId}`;
  return row!;
}

describe("event appends never write the sessions row", () => {
  test("a semantic append advances only the cursor, and list order and lastSequence follow it", async () => {
    const scope = await fixture();
    const a = await session(scope, "First");
    const b = await session(scope, "Second");
    const before = await rowVersion(a.id);
    const [event] = await appendSessionEvents(client.db, scope.workspaceId, a.id, [
      { type: "session.title_set", payload: { title: "Activity", source: "agent" } },
    ]);
    const after = await rowVersion(a.id);
    // Same tuple version: the wide row was neither updated nor locked for update.
    expect(after.xmin).toBe(before.xmin);
    expect(after.ctid).toBe(before.ctid);
    expect(after.cursor_sequence).toBe(before.cursor_sequence + 1);
    expect(after.cursor_xid).not.toBe(before.cursor_xid);
    expect(event?.sequence).toBe(after.cursor_sequence);

    const page = await listSessionsForSubject(client.db, scope.workspaceId, {
      subjectId: scope.subjectId,
      limit: 10,
    });
    expect(page.sessions.map((row) => row.id)).toEqual([a.id, b.id]);
    expect(page.sessions[0]!.lastSequence).toBe(after.cursor_sequence);
    expect((await getSession(client.db, scope.workspaceId, a.id))?.lastSequence).toBe(
      after.cursor_sequence,
    );
  }, 60_000);

  test("an event insert makes no sessions update, so it never waits on a session row share lock", async () => {
    const scope = await fixture();
    const target = await session(scope);
    const holder = await shared.admin.reserve();
    try {
      await holder`begin`;
      // FOR SHARE conflicts with the NO KEY UPDATE a sessions update needs,
      // but not with the KEY SHARE the event's foreign key check takes.
      await holder`select id from sessions where id = ${target.id} for share`;
      const stats = await shared.admin.begin(async (tx) => {
        await tx`set local lock_timeout = '2s'`;
        const [cursor] = await tx<Array<{ last_sequence: number }>>`
          select last_sequence from session_event_cursors where session_id = ${target.id}`;
        await tx`insert into session_events
            (account_id, workspace_id, session_id, sequence, type, payload, occurred_at)
          values (${scope.accountId}, ${scope.workspaceId}, ${target.id},
            ${cursor!.last_sequence + 1}, 'session.title_set',
            ${JSON.stringify({ title: "Locked", source: "agent" })}::jsonb, now())`;
        const [row] = await tx<Array<{ updates: number }>>`
          select n_tup_upd::int updates from pg_stat_xact_user_tables
          where relid = 'sessions'::regclass`;
        return row!;
      });
      expect(stats.updates).toBe(0);
    } finally {
      await holder`rollback`.catch(() => undefined);
      holder.release();
    }
    const after = await rowVersion(target.id);
    const [last] = await shared.admin<Array<{ sequence: number }>>`
      select max(sequence)::int sequence from session_events where session_id = ${target.id}`;
    expect(after.cursor_sequence).toBe(last!.sequence);
  }, 60_000);

  test("a generic append is not blocked by a session state writer holding the row", async () => {
    const scope = await fixture();
    const target = await session(scope);
    const before = await rowVersion(target.id);
    const holder = await shared.admin.reserve();
    try {
      await holder`begin`;
      // What a semantic session-state writer holds while it works.
      await holder`select id from sessions where id = ${target.id} for no key update`;
      const append = appendSessionEvents(client.db, scope.workspaceId, target.id, [
        { type: "session.title_set", payload: { title: "Unblocked", source: "agent" } },
      ]);
      const appended = await Promise.race([append, Bun.sleep(2_000).then(() => null)]);
      await holder`rollback`;
      await append;
      expect(appended).not.toBeNull();
      expect(appended![0]!.sequence).toBe(before.cursor_sequence + 1);
    } finally {
      await holder`rollback`.catch(() => undefined);
      holder.release();
    }
    expect((await rowVersion(target.id)).xmin).toBe(before.xmin);
  }, 60_000);
});
