import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSession,
  getSessionEventSequence,
  getSessionForSubject,
  updateSessionTitleWithEvent,
} from "../src/index";
import { submitTestHumanPrompt } from "../../../test/integration/helpers/session-control";

/*
 * Appending an event must not rewrite the wide `sessions` row only to move its
 * sequence or activity projection. The event cursor is the sequence authority
 * and carries the activity; a `sessions` update that changes nothing but
 * `last_sequence`, `updated_at` or `activity_xid` is a full non-HOT heap and
 * index rewrite of a wide row (both of the first two are indexed) for no state
 * change.
 *
 * A row trigger records every `sessions` update with its trigger depth (1 is
 * an application statement, more is a trigger the event insert fired) and
 * whether anything besides those projection columns changed.
 */

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-event-projection-writes");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
  await shared.admin.unsafe(`
    create table test_session_update_log (
      id bigserial primary key,
      session_id uuid not null,
      depth integer not null,
      projection_only boolean not null
    );
    create function test_log_session_update() returns trigger
      language plpgsql security definer set search_path = public as $$
    begin
      insert into test_session_update_log (session_id, depth, projection_only)
      values (
        new.id,
        pg_trigger_depth(),
        (to_jsonb(new) - array['last_sequence', 'updated_at', 'activity_xid'])
          = (to_jsonb(old) - array['last_sequence', 'updated_at', 'activity_xid'])
      );
      return null;
    end
    $$;
    create trigger zz_test_log_session_update after update on sessions
      for each row execute function test_log_session_update();
  `);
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
    accountName: "Projection writes",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Projection writes",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  return { ...grant, workspaceId: grant.workspaceId!, subjectId };
}

async function updatesSince(sessionId: string, afterId: bigint) {
  const rows = await shared.admin<Array<{ id: string; depth: number; projection_only: boolean }>>`
    select id::text, depth, projection_only from test_session_update_log
    where session_id = ${sessionId} and id > ${afterId.toString()}::bigint order by id`;
  return {
    last: rows.length ? BigInt(rows.at(-1)!.id) : afterId,
    application: rows.filter((row) => row.depth === 1),
    trigger: rows.filter((row) => row.depth > 1),
    applicationProjectionOnly: rows.filter((row) => row.depth === 1 && row.projection_only).length,
    triggerProjectionOnly: rows.filter((row) => row.depth > 1 && row.projection_only).length,
  };
}

async function sequences(sessionId: string) {
  const [row] = await shared.admin<Array<{ projection: number; cursor: number; max: number }>>`
    select s.last_sequence as projection, c.last_sequence as cursor,
      (select max(sequence) from session_events e where e.session_id = s.id) as max
    from sessions s join session_event_cursors c on c.session_id = s.id
    where s.id = ${sessionId}`;
  return row!;
}

describe("session event appends and the sessions row", () => {
  test("no writer rewrites the sessions row only to project the event sequence", async () => {
    const scope = await fixture();
    const created = await createSession(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      initialMessage: "Projection writes",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    let mark = 0n;

    await submitTestHumanPrompt(client.db, {
      ...scope,
      sessionId: created.id,
      text: "exact prompt",
      resources: [],
      tools: [],
      reasoningEffortFallback: "medium",
    });
    let observed = await updatesSince(created.id, mark);
    expect(observed.applicationProjectionOnly).toBe(0);
    mark = observed.last;

    const claim = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId: created.id,
      attemptId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      workflowId: `session-${created.id}`,
      workflowRunId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    expect(claim.action).toBe("claimed");
    observed = await updatesSince(created.id, mark);
    expect(observed.applicationProjectionOnly).toBe(0);
    mark = observed.last;

    // The generic append is the per-event hot path: it changes no session
    // state, so it must not write the sessions row at all.
    const appends = 20;
    for (let index = 0; index < appends; index += 1) {
      await appendSessionEvents(client.db, scope.workspaceId, created.id, [
        { type: "session.route.reconciled", payload: { index } },
      ]);
    }
    observed = await updatesSince(created.id, mark);
    expect(observed.application).toHaveLength(0);
    // Only the cursor trigger's compatibility projection remains, one per
    // insert statement, until the contract migration retires it.
    expect(observed.triggerProjectionOnly).toBeLessThanOrEqual(appends);
    mark = observed.last;

    // A writer with a real state change writes it once, without a second
    // projection-only statement for the sequence.
    const titled = await updateSessionTitleWithEvent(client.db, {
      workspaceId: scope.workspaceId,
      sessionId: created.id,
      title: "A real title",
      source: "agent",
    });
    expect(titled.updated).toBe(true);
    observed = await updatesSince(created.id, mark);
    expect(observed.application.length).toBeGreaterThan(0);
    expect(observed.applicationProjectionOnly).toBe(0);

    const [cursor] = await shared.admin<Array<{ last_sequence: number; max: number }>>`
      select c.last_sequence, (select max(sequence) from session_events e where e.session_id = c.session_id) as max
      from session_event_cursors c where c.session_id = ${created.id}`;
    expect(cursor!.last_sequence).toBe(cursor!.max);
  }, 120_000);

  test("raw delta batches never write the sessions row", async () => {
    const scope = await fixture();
    const created = await createSession(client.db, {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      initialMessage: "Raw deltas",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const [start] = await shared.admin<Array<{ mark: string }>>`
      select coalesce(max(id), 0)::text as mark from test_session_update_log`;
    const appends = 12;
    for (let index = 0; index < appends; index += 1) {
      await appendSessionEvents(client.db, scope.workspaceId, created.id, [
        { type: "agent.message.delta", payload: { text: `fragment-${index}` } },
        { type: "agent.reasoning.delta", payload: { text: `thought-${index}` } },
      ]);
      const current = await sequences(created.id);
      expect(current.cursor).toBe(current.max);
    }
    const observed = await updatesSince(created.id, BigInt(start!.mark));
    // Neither the application nor the cursor trigger touches the wide row:
    // the compatibility projection simply lags until a semantic event.
    expect(observed.application).toHaveLength(0);
    expect(observed.trigger).toHaveLength(0);
    expect((await sequences(created.id)).projection).toBeLessThan(
      (await sequences(created.id)).cursor,
    );
  }, 120_000);

  test("reads refuse a cursor behind the newest durable event", async () => {
    // The cursor used to be checked against the lagging sessions projection;
    // the durable events are the authority the cursor can never fall behind.
    const scope = await fixture();
    const create = (initialMessage: string) =>
      createSession(client.db, {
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
    const created = await create("Corrupt cursor");
    // A sibling with more events: each session is judged by its own events.
    const sibling = await create("Busy sibling");
    await appendSessionEvents(
      client.db,
      scope.workspaceId,
      sibling.id,
      Array.from({ length: 5 }, (_, index) => ({
        type: "agent.message.delta" as const,
        payload: { text: `sibling-${index}` },
      })),
    );
    await appendSessionEvents(client.db, scope.workspaceId, created.id, [
      { type: "agent.message.delta", payload: { text: "fragment" } },
    ]);
    const reads = [
      () => getSession(client.db, scope.workspaceId, created.id),
      () => getSessionEventSequence(client.db, scope.workspaceId, created.id),
      () => getSessionForSubject(client.db, scope.workspaceId, created.id, scope.subjectId),
    ];
    const { cursor, max } = await sequences(created.id);
    expect(cursor).toBe(max);
    for (const read of reads) await expect(read()).resolves.toBeTruthy();
    await shared.admin`
      update session_event_cursors set last_sequence = ${max - 1} where session_id = ${created.id}`;
    try {
      for (const read of reads) {
        await expect(read()).rejects.toThrow("Session event cursor invariant failed");
      }
    } finally {
      await shared.admin`
        update session_event_cursors set last_sequence = ${cursor} where session_id = ${created.id}`;
    }
  }, 120_000);
});
