import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  consoleSessionCounts,
  createDb,
  createSession,
  getSession,
  listSessionsForSubject,
  sessionEventInsertWritesSession,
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
async function connectionWait(sessionId: string) {
  const [row] = await shared.admin<Array<{ keys: string[] | null; since: Date | null }>>`
    select awaiting_connection_keys keys, awaiting_connection_since since
    from sessions where id = ${sessionId}`;
  return row!;
}
async function untilBlocked(pid: number) {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await shared.admin<Array<{ blocked: boolean }>>`
      select cardinality(pg_blocking_pids(${pid}::integer)) > 0 blocked`;
    if (row!.blocked) return;
    await Bun.sleep(10);
  }
  throw new Error(`backend ${pid} never blocked`);
}
async function deadlocks() {
  const [row] = await shared.admin<Array<{ count: string }>>`
    select deadlocks::text count from pg_stat_database where datname = current_database()`;
  return Number(row!.count);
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

  test("a connection-card withdrawal clears its wait when a state writer races it for the cursor", async () => {
    const scope = await fixture();
    const target = await session(scope);
    const key = "connection-card:race";
    await appendSessionEvents(client.db, scope.workspaceId, target.id, [
      {
        type: "session.notification.posted",
        payload: { key, title: "Connect the tracker", body: "Connect it to continue." },
      },
    ]);
    expect((await connectionWait(target.id)).keys).toEqual([key]);
    const [timeout] = await shared.admin<Array<{ ms: number }>>`
      select setting::int ms from pg_settings where name = 'deadlock_timeout'`;
    const before = await deadlocks();
    let reached!: () => void;
    const atBarrier = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => (release = resolve));
    // The withdrawal stops after taking its session and cursor locks.
    const withdrawal = appendSessionEvents(
      client.db,
      scope.workspaceId,
      target.id,
      [{ type: "session.notification.withdrawn", payload: { key } }],
      {
        onlyIf: async () => {
          reached();
          await barrier;
          return true;
        },
      },
    );
    const writer = await shared.admin.reserve();
    let writing: Promise<unknown> = Promise.resolve();
    try {
      await atBarrier;
      await writer`begin`;
      const [backend] = await writer<Array<{ pid: number }>>`select pg_backend_pid() pid`;
      // A session state writer: the session row first, then the event cursor.
      writing = (async () => {
        await writer`select id from sessions where id = ${target.id} for no key update`;
        await writer`select session_id from session_event_cursors
          where session_id = ${target.id} for update`;
      })().catch((error: unknown) => error);
      await untilBlocked(backend!.pid);
      // Let the writer's one deadlock check pass first, so the withdrawal's
      // trigger is the backend that finds any cycle, as in production.
      await Bun.sleep(timeout!.ms + 500);
      release();
      const events = await withdrawal;
      expect(events.map((event) => event.type)).toEqual(["session.notification.withdrawn"]);
      await writing;
      await writer`commit`;
    } finally {
      release();
      await withdrawal.catch(() => undefined);
      await writer`rollback`.catch(() => undefined);
      writer.release();
    }
    // With KEY SHARE the trigger's session update deadlocked with the writer
    // and its exception handler swallowed it: the withdrawal committed and
    // the chat kept waiting on a card that was gone.
    expect(await connectionWait(target.id)).toEqual({ keys: null, since: null });
    expect(await deadlocks()).toBe(before);
  }, 60_000);

  test("the appender's session-writing event types cover every session_events trigger that updates sessions", async () => {
    // A new trigger that updates sessions on an event insert must add its
    // event types to sessionEventInsertWritesSession, so their appends keep
    // the session write lock ahead of the cursor.
    const triggers = await shared.admin<Array<{ name: string; definition: string }>>`
      select t.tgname name, pg_get_triggerdef(t.oid) definition
      from pg_trigger t join pg_proc p on p.oid = t.tgfoid
      where t.tgrelid = 'session_events'::regclass and not t.tgisinternal
        and p.prosrc ~* '\\mupdate\\s+(only\\s+)?sessions\\M'
      order by t.tgname`;
    expect(triggers.map((trigger) => trigger.name)).toEqual([
      "session_events_connection_wait_v1",
      "session_started_execution_context",
    ]);
    for (const trigger of triggers) {
      expect(trigger.definition).toContain("'turn.started'::text");
    }
    expect(sessionEventInsertWritesSession({ type: "turn.started" })).toBe(true);
    for (const type of ["session.notification.posted", "session.notification.withdrawn"]) {
      expect(sessionEventInsertWritesSession({ type, payload: { key: "connection-card:x" } })).toBe(
        true,
      );
      expect(sessionEventInsertWritesSession({ type, payload: { key: "other:x" } })).toBe(false);
    }
    expect(
      sessionEventInsertWritesSession({ type: "session.title_set", payload: { title: "x" } }),
    ).toBe(false);
  }, 60_000);

  test("Console counts a chat that was active in the window though created before it", async () => {
    const scope = await fixture();
    const target = await session(scope, "Older chat");
    await Bun.sleep(50);
    const since = new Date().toISOString();
    await Bun.sleep(50);
    await appendSessionEvents(client.db, scope.workspaceId, target.id, [
      { type: "session.title_set", payload: { title: "New answer", source: "agent" } },
    ]);
    const counts = await consoleSessionCounts(client.db, scope.accountId, [scope.workspaceId], {
      since,
      until: new Date(Date.now() + 60_000).toISOString(),
    });
    expect(counts.sessions.get(scope.workspaceId)).toBe(1);
    const last = counts.lastActivity.get(scope.workspaceId);
    expect(last).toBeDefined();
    expect(Date.parse(last!)).toBeGreaterThanOrEqual(Date.parse(since));
    const detail = await getSession(client.db, scope.workspaceId, target.id);
    expect(Date.parse(last!)).toBe(new Date(detail!.updatedAt).getTime());
  }, 60_000);
});
