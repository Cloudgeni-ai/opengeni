import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { waitFor } from "@opengeni/testing/process";
import postgres from "postgres";
import {
  createSessionListChangeSource,
  type SessionListNotification,
} from "../src/session-list-notifications";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  createChannel,
  createDb,
  createSession,
  createScheduledTask,
  ensureManagedAccessForUser,
  grantWorkspaceAccess,
  listVisibleSessionInvalidationIds,
  withSessionRlsActorContext,
  SessionListAccessError,
  requestSessionArchive,
  setSessionPin,
  updateChannel,
  updateScheduledTask,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let listener: postgres.Sql;
const changes: Array<Record<string, unknown>> = [];
const barriers = new Map<string, () => void>();
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-list-invalidation");
  if (!acquired) throw new Error("Real PostgreSQL required");
  shared = acquired;
  client = createDb(shared.appUrl);
  listener = postgres(shared.appUrl, { max: 1 });
  await listener.listen("opengeni_session_lists", (payload) => {
    const barrier = barriers.get(payload);
    if (barrier) {
      barriers.delete(payload);
      barrier();
    } else changes.push(JSON.parse(payload));
  });
}, 180_000);
afterAll(async () => {
  await listener?.end();
  await client?.close();
  await shared?.release();
  // Releasing the shared cluster can take seconds on a loaded machine.
}, 60_000);

test("hint IDs use list RLS, exact host scope and current membership", async () => {
  const id = crypto.randomUUID();
  const access = await ensureManagedAccessForUser(client.db, {
    userId: id,
    email: `${id}@example.test`,
    name: "Hint authority",
  });
  const grant = access.workspaceGrants.find(
    (item) => item.workspaceId === access.defaultWorkspaceId,
  )!;
  const viewer = `user:viewer-${crypto.randomUUID()}`;
  await grantWorkspaceAccess(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: viewer,
    role: "member",
    permissions: ["sessions:read"],
  });
  const input = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "Hint visibility",
    model: "test-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none" as const,
    resources: [],
    metadata: {},
  };
  const root = await createSession(client.db, input);
  const child = await createSession(client.db, { ...input, parentSessionId: root.id });
  const privateOwner = grant.subjectId;
  const hidden = await withSessionRlsActorContext({ subjectId: privateOwner }, () =>
    createSession(client.db, {
      ...input,
      visibility: "user_private",
      subjectId: privateOwner,
      createdBy: { kind: "subject", subjectId: privateOwner },
    }),
  );
  const candidates = [root.id, child.id, hidden.id, crypto.randomUUID()];
  const authority = { subjectId: viewer };
  expect(
    (
      await listVisibleSessionInvalidationIds(client.db, grant.workspaceId, candidates, authority)
    ).sort(),
  ).toEqual([root.id, child.id].sort());
  expect(
    await listVisibleSessionInvalidationIds(client.db, grant.workspaceId, candidates, {
      ...authority,
      authorizationScope: { kind: "scoped", rootSessionIds: [], sessionIds: [child.id] },
    }),
  ).toEqual([child.id]);
  await expect(
    listVisibleSessionInvalidationIds(client.db, grant.workspaceId, candidates, {
      subjectId: `user:${crypto.randomUUID()}`,
    }),
  ).rejects.toBeInstanceOf(SessionListAccessError);
});

test("one listener serves consumers and forces reconciliation after connection loss", async () => {
  const source = createSessionListChangeSource(shared.appUrl, { reconnectDelayMs: 5 });
  const first: SessionListNotification[] = [];
  const second: SessionListNotification[] = [];
  const releaseFirst = source.subscribe((event) => first.push(event));
  const releaseSecond = source.subscribe((event) => second.push(event));
  try {
    await waitFor(() => first.some((event) => event.type === "connected"));
    expect(second.some((event) => event.type === "connected")).toBe(true);
    const backends = await shared.admin<{ pid: number }[]>`
      select pid from pg_stat_activity where datname=current_database()
        and usename=${new URL(shared.appUrl).username}
        and (query='select current_schema() as schema' or query like 'with beat as (%')`;
    expect(backends).toHaveLength(1);
    await shared.admin`select pg_terminate_backend(${backends[0]!.pid})`;
    await waitFor(() => first.filter((event) => event.type === "connected").length === 2);
    expect(first.map((event) => event.type)).toEqual([
      "disconnected",
      "connected",
      "disconnected",
      "connected",
    ]);
    const payload = {
      schema: "public",
      workspaceId: crypto.randomUUID(),
      sessionId: null,
      subjectId: null,
      all: true,
    };
    await shared.admin`select pg_notify('opengeni_session_lists', ${JSON.stringify(payload)})`;
    await waitFor(() => first.some((event) => event.type === "change"));
    expect(second.at(-1)).toEqual({ type: "change", change: payload });
    // Another embedded installation's schema must not enter this source.
    await shared.admin`select pg_notify('opengeni_session_lists', ${JSON.stringify({ ...payload, schema: "other" })})`;
    await drain();
    expect(first.filter((event) => event.type === "change")).toHaveLength(1);
  } finally {
    releaseFirst();
    releaseSecond();
    await source.close();
  }
});

// One notification from a later committed transaction is an ordered barrier,
// avoiding timing sleeps and negative assertions against an undrained socket.
async function drain(): Promise<void> {
  const marker = crypto.randomUUID();
  const received = new Promise<void>((resolve) => barriers.set(marker, resolve));
  await shared.admin`select pg_notify('opengeni_session_lists', ${marker})`;
  await received;
}

test("commit hints coalesce, roll back, and ignore raw deltas and unrelated metadata", async () => {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "List hints",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "List hints",
    subjectId: `reader:${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "List fixture",
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    resources: [],
    metadata: {},
  });
  await drain();
  changes.length = 0;
  const installed =
    await shared.admin`select tgname,tgenabled from pg_trigger where tgname='sessions_list_update'`;
  expect(installed).toHaveLength(1);
  await shared.admin.begin(async (tx) => {
    const changed =
      await tx`update sessions set title='First',title_source='user' where id=${session.id} returning title`;
    expect([...changed]).toEqual([{ title: "First" }]);
    await tx`update sessions set title='Second' where id=${session.id}`;
    await tx`update sessions set title='Final' where id=${session.id}`;
    expect(changes).toHaveLength(0);
  });
  await drain();
  expect(changes).toEqual([
    {
      schema: "public",
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: null,
      all: false,
    },
  ]);
  changes.length = 0;
  await expect(
    shared.admin.begin(async (tx) => {
      await tx`update sessions set title='Rolled back' where id=${session.id}`;
      throw new Error("rollback fixture");
    }),
  ).rejects.toThrow("rollback fixture");
  await appendSessionEvents(
    client.db,
    grant.workspaceId,
    session.id,
    Array.from({ length: 30 }, () => ({
      type: "agent.message.delta" as const,
      payload: { text: "token" },
    })),
  );
  await shared.admin`update sessions set metadata=metadata || '{"unrelated":"value"}'::jsonb where id=${session.id}`;
  await shared.admin`update sessions set title=title where id=${session.id}`;
  await drain();
  expect(changes).toHaveLength(0);

  await appendSessionEvents(client.db, grant.workspaceId, session.id, [
    {
      type: "session.title_set",
      payload: { title: "Semantic activity" },
    },
  ]);
  await drain();
  expect(changes).toHaveLength(1);
  expect(changes[0]?.sessionId).toBe(session.id);
  changes.length = 0;
  // Activity hints come from the event cursor (2071): the semantic event above
  // never wrote the sessions row, and a session write that only moves its
  // activity reaches the cursor through the 1878 mirror, so it still sends
  // exactly one hint, not one per table.
  const [cursorTrigger] = await shared.admin`select count(*)::int as count from pg_trigger
    where tgrelid = 'session_event_cursors'::regclass
      and tgname = 'session_event_cursors_list_activity_update'`;
  expect(cursorTrigger!.count).toBe(1);
  await shared.admin`update sessions set updated_at = updated_at + interval '1 second'
    where id=${session.id}`;
  await drain();
  expect(changes).toEqual([
    {
      schema: "public",
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: null,
      all: false,
    },
  ]);
  changes.length = 0;
  await setSessionPin(client.db, {
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    subjectId: grant.subjectId,
    pinned: true,
  });
  await drain();
  expect(changes).toHaveLength(1);
  expect(changes[0]?.subjectId).toBe(grant.subjectId);
  changes.length = 0;
  await requestSessionArchive(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    subjectId: grant.subjectId,
  });
  await drain();
  expect(changes).toHaveLength(1);
  // Archive is shared, so every member's list changes.
  expect(changes[0]).toMatchObject({ sessionId: session.id, subjectId: null });

  changes.length = 0;
  await shared.admin`delete from sessions where id=${session.id}`;
  await drain();
  expect(changes).toContainEqual({
    schema: "public",
    workspaceId: grant.workspaceId,
    sessionId: null,
    subjectId: null,
    all: true,
  });
});

test("a schedule timing edit alone refreshes lists, since it decides the upcoming icon", async () => {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Schedule hints",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Schedule hints",
    subjectId: `reader:${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "Schedule target",
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    resources: [],
    metadata: {},
  });
  const earlier = new Date(Date.now() - 3_600_000).toISOString();
  const later = new Date(Date.now() + 3_600_000).toISOString();
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    name: "Checkpoint",
    status: "active",
    schedule: { type: "once", runAt: earlier, timeZone: "UTC" },
    temporalScheduleId: crypto.randomUUID(),
    runMode: "existing_session",
    overlapPolicy: "skip",
    targetSessionId: session.id,
    agentConfig: { prompt: "Review", resources: [], tools: [], metadata: {} },
    createdBy: { kind: "service", subjectId: "scheduler" },
    metadata: {},
  });
  await drain();
  changes.length = 0;

  // Moving a past one-time run into the future makes it upcoming again.
  await updateScheduledTask(client.db, grant.workspaceId, task.id, {
    schedule: { type: "once", runAt: later, timeZone: "UTC" },
  });
  await drain();
  expect(changes).toEqual([
    {
      schema: "public",
      workspaceId: grant.workspaceId,
      sessionId: null,
      subjectId: null,
      all: true,
    },
  ]);
  changes.length = 0;

  // An unchanged spec, or an edit that cannot change the icon, stays quiet.
  await shared.admin`update scheduled_tasks set schedule=schedule where id=${task.id}`;
  await updateScheduledTask(client.db, grant.workspaceId, task.id, { name: "Renamed" });
  await drain();
  expect(changes).toHaveLength(0);
});

async function listFixture(name: string) {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: name,
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: name,
    subjectId: `reader:${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: name,
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    resources: [],
    metadata: {},
  });
  await drain();
  changes.length = 0;
  return {
    workspaceId: grant.workspaceId,
    sessionId: session.id,
    hint: {
      schema: "public",
      workspaceId: grant.workspaceId,
      sessionId: session.id,
      subjectId: null,
      all: false,
    },
  };
}

test("while a pump drains, list writes commit without NOTIFY and N writes become one hint", async () => {
  const fixture = await listFixture("Queued hints");
  // A listening process whose next drain is far off: its first drain at
  // connect registers it as a pump.
  const source = createSessionListChangeSource(shared.appUrl, {
    reconnectDelayMs: 5,
    hintPump: { intervalMs: 60_000 },
  });
  const received: SessionListNotification[] = [];
  const release = source.subscribe((event) => received.push(event));
  let closed = false;
  try {
    await waitFor(() => received.some((event) => event.type === "connected"));
    await waitFor(async () => {
      // Before migration 2018 there is nothing to register in.
      const [table] = await shared.admin<{ missing: boolean }[]>`
        select to_regclass('session_list_hint_pumps') is null as missing`;
      if (table!.missing) return true;
      const [pumps] = await shared.admin<{ count: number }[]>`
        select count(*)::int as count from session_list_hint_pumps
        where alive_until > clock_timestamp()`;
      return pumps!.count === 1;
    });

    for (let i = 0; i < 25; i++) {
      await shared.admin`update sessions set updated_at=clock_timestamp() where id=${fixture.sessionId}`;
    }
    await shared.admin.begin(async (tx) => {
      await tx`update sessions set title='Queued',title_source='user' where id=${fixture.sessionId}`;
      await tx`update sessions set updated_at=clock_timestamp() where id=${fixture.sessionId}`;
    });
    await drain();
    // The 26 commits sent nothing themselves (each used to notify at commit).
    expect(changes).toEqual([]);
    expect(received.filter((event) => event.type === "change")).toEqual([]);
    const [queued] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from session_list_hint_outbox`;
    expect(queued!.count).toBeGreaterThanOrEqual(26);

    // A closing pump leaves and drains: one hint for the 26 writes, after commit.
    release();
    await source.close();
    closed = true;
    await waitFor(() => changes.length > 0);
    await drain();
    expect(changes).toEqual([fixture.hint]);
    const [left] = await shared.admin<{ outbox: number; pumps: number }[]>`
      select (select count(*) from session_list_hint_outbox)::int as outbox,
        (select count(*) from session_list_hint_pumps)::int as pumps`;
    expect(left).toEqual({ outbox: 0, pumps: 0 });
  } finally {
    if (!closed) {
      release();
      await source.close();
    }
  }

  // A draining process sends each committed write's hint; a rolled-back one queues nothing.
  const fast = createSessionListChangeSource(shared.appUrl, {
    reconnectDelayMs: 5,
    hintPump: { intervalMs: 20 },
  });
  const events: SessionListNotification[] = [];
  const releaseFast = fast.subscribe((event) => events.push(event));
  try {
    await waitFor(async () => {
      const [pumps] = await shared.admin<{ count: number }[]>`
        select count(*)::int as count from session_list_hint_pumps
        where alive_until > clock_timestamp()`;
      return pumps!.count === 1;
    });
    changes.length = 0;
    await expect(
      shared.admin.begin(async (tx) => {
        await tx`update sessions set updated_at=clock_timestamp() where id=${fixture.sessionId}`;
        throw new Error("rollback fixture");
      }),
    ).rejects.toThrow("rollback fixture");
    const [afterRollback] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from session_list_hint_outbox`;
    expect(afterRollback!.count).toBe(0);
    await shared.admin`update sessions set updated_at=clock_timestamp() where id=${fixture.sessionId}`;
    await waitFor(() => events.some((event) => event.type === "change"));
    await drain();
    expect(changes).toEqual([fixture.hint]);
    expect(events.filter((event) => event.type === "change")).toEqual([
      { type: "change", change: fixture.hint },
    ]);
  } finally {
    releaseFast();
    await fast.close();
  }
});

test("a writer that queued a hint while the last pump left is notified when it commits after", async () => {
  const fixture = await listFixture("Retiring pump");
  const source = createSessionListChangeSource(shared.appUrl, {
    reconnectDelayMs: 5,
    hintPump: { intervalMs: 60_000 },
  });
  const release = source.subscribe(() => undefined);
  const writer = await shared.admin.reserve();
  let closing: Promise<void> | undefined;
  let open = false;
  try {
    await waitFor(async () => {
      const [pumps] = await shared.admin<{ count: number }[]>`
        select count(*)::int as count from session_list_hint_pumps
        where alive_until > clock_timestamp()`;
      return pumps!.count === 1;
    });
    changes.length = 0;
    // The writer sees the pump and queues its hint, then stays open while the
    // last pump leaves (an API process stopping in a rollback).
    await writer`begin`;
    open = true;
    await writer`update sessions set updated_at=clock_timestamp() where id=${fixture.sessionId}`;
    release();
    closing = source.close();
    await waitFor(async () => {
      const [pumps] = await shared.admin<{ count: number }[]>`
        select count(*)::int as count from session_list_hint_pumps`;
      return pumps!.count === 0;
    });
    // Time for a final drain that does not wait for the writer to run.
    await Promise.race([closing, Bun.sleep(300)]);
    await writer`commit`;
    open = false;
    await closing;
    await drain();
    // The listener still connected (an older binary's) receives the hint.
    expect(changes).toEqual([fixture.hint]);
    const [left] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from session_list_hint_outbox`;
    expect(left!.count).toBe(0);
  } finally {
    if (open) await writer`rollback`;
    writer.release();
    if (!closing) {
      release();
      closing = source.close();
    }
    await closing;
    await shared.admin`delete from session_list_hint_outbox`;
  }
});

test("a writer that commits after the last pump stopped waiting for it sends its own hint", async () => {
  const fixture = await listFixture("Late commit");
  const source = createSessionListChangeSource(shared.appUrl, {
    reconnectDelayMs: 5,
    hintPump: { intervalMs: 60_000, retireFenceMs: 100 },
  });
  const release = source.subscribe(() => undefined);
  const writer = await shared.admin.reserve();
  let closed = false;
  let open = false;
  try {
    await waitFor(async () => {
      const [pumps] = await shared.admin<{ count: number }[]>`
        select count(*)::int as count from session_list_hint_pumps
        where alive_until > clock_timestamp()`;
      return pumps!.count === 1;
    });
    changes.length = 0;
    await writer`begin`;
    open = true;
    await writer`update sessions set title='Late',title_source='user' where id=${fixture.sessionId}`;
    await writer`update sessions set updated_at=clock_timestamp() where id=${fixture.sessionId}`;
    // The last pump leaves, gives up waiting for the open writer and drains.
    release();
    await source.close();
    closed = true;
    await writer`commit`;
    open = false;
    // No other write follows: the commit itself sends the hint.
    await drain();
    expect(changes).toEqual([fixture.hint]);
    const [left] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from session_list_hint_outbox`;
    expect(left!.count).toBe(0);
  } finally {
    if (open) await writer`rollback`;
    writer.release();
    if (!closed) {
      release();
      await source.close();
    }
    await shared.admin`delete from session_list_hint_outbox`;
  }
}, 30_000);

test("a late writer with more hints than one batch sends them all as it commits", async () => {
  const fixture = await listFixture("Late large commit");
  const source = createSessionListChangeSource(shared.appUrl, {
    reconnectDelayMs: 5,
    hintPump: { intervalMs: 60_000, retireFenceMs: 100 },
  });
  const release = source.subscribe(() => undefined);
  const writer = await shared.admin.reserve();
  let closed = false;
  let open = false;
  const extra = 10_000;
  try {
    await waitFor(async () => {
      const [pumps] = await shared.admin<{ count: number }[]>`
        select count(*)::int as count from session_list_hint_pumps
        where alive_until > clock_timestamp()`;
      return pumps!.count === 1;
    });
    changes.length = 0;
    await writer`begin`;
    open = true;
    // A real list write queues the first hint and arms the commit check;
    // then the same transaction queues 10,000 more distinct hints, one
    // batch's worth past it.
    await writer`update sessions set title='Late large',title_source='user' where id=${fixture.sessionId}`;
    await writer`insert into session_list_hint_outbox (payload)
      select (${JSON.stringify(fixture.hint)}::jsonb
        || jsonb_build_object('sessionId', gen_random_uuid()))::text
      from generate_series(1, ${extra})`;
    release();
    await source.close();
    closed = true;
    await writer`commit`;
    open = false;
    await drain();
    expect(changes).toHaveLength(extra + 1);
    expect(changes).toContainEqual(fixture.hint);
    const [left] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from session_list_hint_outbox`;
    expect(left!.count).toBe(0);
  } finally {
    if (open) await writer`rollback`;
    writer.release();
    if (!closed) {
      release();
      await source.close();
    }
    await shared.admin`delete from session_list_hint_outbox`;
  }
}, 60_000);

test("without a live pump, writes notify as before and send what an expired pump left", async () => {
  const fixture = await listFixture("Expired pump");
  const left = { ...fixture.hint, sessionId: crypto.randomUUID() };
  await shared.admin`insert into session_list_hint_pumps (pump_id, alive_until)
    values (${crypto.randomUUID()}, clock_timestamp() - interval '1 second')`;
  await shared.admin`insert into session_list_hint_outbox (payload) values (${JSON.stringify(left)})`;
  try {
    await shared.admin`update sessions set updated_at=clock_timestamp() where id=${fixture.sessionId}`;
    await drain();
    expect(changes).toHaveLength(2);
    expect(changes).toContainEqual(left);
    expect(changes).toContainEqual(fixture.hint);
    const [queued] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from session_list_hint_outbox`;
    expect(queued!.count).toBe(0);

    changes.length = 0;
    await shared.admin`update sessions set updated_at=clock_timestamp() where id=${fixture.sessionId}`;
    await drain();
    expect(changes).toEqual([fixture.hint]);
  } finally {
    await shared.admin`delete from session_list_hint_pumps`;
    await shared.admin`delete from session_list_hint_outbox`;
  }
});

test("a project's avatar or description change refreshes lists, since the sidebar shows them", async () => {
  const id = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Project hints",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Project hints",
    subjectId: `reader:${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  const project = await createChannel(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    name: "Design",
  });
  const everyList = {
    schema: "public",
    workspaceId: grant.workspaceId,
    sessionId: null,
    subjectId: null,
    all: true,
  };
  await drain();
  changes.length = 0;

  await updateChannel(client.db, grant.workspaceId, project.id, {
    avatar: { kind: "emoji", emoji: "🎨", hue: 275 },
  });
  await drain();
  expect(changes).toEqual([everyList]);
  changes.length = 0;

  await updateChannel(client.db, grant.workspaceId, project.id, {
    description: "Interface polish",
  });
  await drain();
  expect(changes).toEqual([everyList]);
  changes.length = 0;

  // Writing the same profile again stays quiet.
  await shared.admin`update channels set avatar=avatar, description=description where id=${project.id}`;
  await drain();
  expect(changes).toHaveLength(0);
});
