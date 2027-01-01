import { afterAll, beforeAll, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  deleteSessionTreeIfQuiescent,
  evaluateSessionControl,
  evaluateSessionControls,
  evaluateSessionDiscoveryControls,
  peekSessionWork,
  SessionControlInvariantError,
  SessionMissingFromWorkspaceError,
  withWorkspaceRls,
} from "../src/index";
import { armedGoalContinuationIsWorkTx } from "../src/sessions/work-peek";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
let adminClient: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-work-peek-concurrent-delete");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
  adminClient = createDb(shared.adminUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await adminClient?.close();
  await shared?.release();
}, 180_000);

async function seedSession() {
  const id = crypto.randomUUID();
  const grant = (
    await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: id,
      accountName: "Peek concurrent delete",
      workspaceExternalSource: "test",
      workspaceExternalId: id,
      workspaceName: "Peek concurrent delete",
      subjectId: `peek-delete-${id}`,
    })
  ).workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "hello",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return { grant, session };
}

for (const observer of [true, false]) {
  test(`a session deleted while the peek waits for workspace control is observed as absent (observer=${observer})`, async () => {
    const { grant, session } = await seedSession();
    const lockKey = `workspace-control:${grant.workspaceId}`;
    let peek: Promise<unknown> | undefined;
    // A workspace-wide change holds the workspace-control key exclusively. The
    // peek reads the session row first, then waits on that key. The session
    // is deleted meanwhile, so it is gone when the peek's control read runs.
    await shared.admin.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      peek = peekSessionWork(
        client.db,
        grant.workspaceId,
        session.id,
        true,
        observer ? grant.accountId : undefined,
      ).then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      const deadline = Date.now() + 10_000;
      for (;;) {
        const [waiting] = await shared.admin`
          select count(*)::int as count from pg_locks
          where locktype = 'advisory' and not granted
            and pid in (select pid from pg_stat_activity where datname = current_database())`;
        if (waiting!.count > 0) break;
        if (Date.now() > deadline) throw new Error("peek never waited for workspace control");
        await Bun.sleep(20);
      }
      await tx`delete from sessions where workspace_id = ${grant.workspaceId} and id = ${session.id}`;
    });
    const outcome = (await peek!) as { value?: unknown; error?: unknown };
    expect(outcome.error).toBeUndefined();
    expect(outcome.value).toEqual({ kind: observer ? "unavailable" : "idle" });
  }, 60_000);
}

type Seeded = Awaited<ReturnType<typeof seedSession>>;

test("an armed goal whose session is deleted during the check is no work", async () => {
  const { grant, session } = await seedSession();
  await shared.admin`
    insert into session_goals (account_id, workspace_id, session_id, status, text,
      continuation_wake_revision, continuation_observed_revision)
    values (${grant.accountId}, ${grant.workspaceId}, ${session.id}, 'active', 'ship it', 1, 0)`;
  const check = () =>
    withWorkspaceRls(client.db, grant.workspaceId, (db) =>
      armedGoalContinuationIsWorkTx(db, grant.workspaceId, session.id),
    );
  expect(await check()).toBe(true);
  let checking: Promise<{ value: unknown } | { error: unknown }> | undefined;
  // The check has read the goal and the session when it waits for this key.
  await shared.admin.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`workspace-control:${grant.workspaceId}`}, 0))`;
    const [self] = await tx<{ pid: number }[]>`select pg_backend_pid() as pid`;
    checking = check().then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );
    const deadline = Date.now() + 10_000;
    for (;;) {
      const [waiting] = await shared.admin<{ count: number }[]>`
        select count(*)::int as count from pg_stat_activity
        where ${self!.pid} = any(pg_blocking_pids(pid))`;
      if (waiting!.count > 0) break;
      if (Date.now() > deadline) throw new Error("the check never waited for workspace control");
      await Bun.sleep(10);
    }
    await tx`delete from sessions where workspace_id = ${grant.workspaceId} and id = ${session.id}`;
  });
  expect(await checking!).toEqual({ value: false });
}, 60_000);

/** Put the chat on a turn that waits for a person's answer. */
async function waitForAnswer({ grant, session }: Seeded) {
  const turnId = crypto.randomUUID();
  const triggerEventId = crypto.randomUUID();
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`
      insert into session_events (id, account_id, workspace_id, session_id, sequence, type, payload)
      select ${triggerEventId}, account_id, workspace_id, session_id, last_sequence + 1,
        'user.message', '{}'::jsonb
      from session_event_cursors where session_id = ${session.id}`;
    await tx`
      update session_event_cursors set last_sequence = last_sequence + 1
      where session_id = ${session.id}`;
    await tx`
      insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
        temporal_workflow_id, status, position, prompt, model, reasoning_effort, sandbox_backend,
        source, initiator_kind, initiator_subject_id, subscription_authority)
      values (${turnId}, ${grant.accountId}, ${grant.workspaceId}, ${session.id},
        ${triggerEventId}, 'workflow', 'requires_action', 1, 'prompt', 'scripted-model',
        'medium', 'none', 'user', 'subject', ${grant.subjectId},
        '{"version": 2, "personal": []}'::jsonb)`;
    await tx`
      update sessions set status = 'requires_action', active_turn_id = ${turnId}
      where id = ${session.id}`;
  });
  return { turnId, triggerEventId };
}

function peekAs({ grant, session }: Seeded, observer: boolean) {
  return peekSessionWork(
    client.db,
    grant.workspaceId,
    session.id,
    true,
    observer ? grant.accountId : undefined,
  );
}

// The peek holds the workspace-control key in share mode for its whole
// transaction. So does a chat's deletion, which lets unrelated messages through
// and therefore the peek as well. Each gate stops the peek in front of one
// read, and the product's own deletion then commits before that read runs.
for (const { name, gate, answering } of [
  { name: "admission cursor", gate: "session_event_cursors", answering: false },
  { name: "active turn", gate: "subscription_capacity_waiters", answering: true },
  { name: "turn's trigger", gate: "session_events", answering: true },
]) {
  for (const observer of [true, false]) {
    test(`a session deleted before the peek reads its ${name} is observed as absent (observer=${observer})`, async () => {
      const seeded = await seedSession();
      const { grant, session } = seeded;
      const answer = answering ? await waitForAnswer(seeded) : null;
      let peek: Promise<{ value: unknown } | { error: unknown }> | undefined;
      await adminClient.db.transaction(async (tx) => {
        await tx.execute(sql`lock table ${sql.identifier(gate)} in access exclusive mode`);
        const [self] = (await tx.execute(sql`select pg_backend_pid() as pid`)) as unknown as Array<{
          pid: number;
        }>;
        peek = peekAs(seeded, observer).then(
          (value) => ({ value }),
          (error: unknown) => ({ error }),
        );
        const deadline = Date.now() + 10_000;
        for (;;) {
          // Blocked on the gate while it already holds the control key.
          const [waiting] = await shared.admin<{ count: number }[]>`
            select count(*)::int as count from pg_stat_activity activity
            where ${self!.pid} = any(pg_blocking_pids(activity.pid))
              and exists (select 1 from pg_locks held where held.pid = activity.pid
                and held.locktype = 'advisory' and held.granted and held.mode = 'ShareLock')`;
          if (waiting!.count > 0) break;
          if (Date.now() > deadline) throw new Error(`the peek never reached its ${name}`);
          await Bun.sleep(10);
        }
        if (answer) {
          // The question is withdrawn first: a chat with open work is not deleted.
          await tx.execute(sql`set local session_replication_role = replica`);
          await tx.execute(
            sql`update session_turns set status = 'cancelled', finished_at = now()
              where id = ${answer.turnId}`,
          );
          await tx.execute(
            sql`update sessions set status = 'idle', active_turn_id = null where id = ${session.id}`,
          );
          await tx.execute(sql`set local session_replication_role = origin`);
        }
        expect(
          await deleteSessionTreeIfQuiescent(tx as unknown as typeof adminClient.db, {
            workspaceId: grant.workspaceId,
            subjectId: grant.subjectId,
            sessionId: session.id,
          }),
        ).toMatchObject({ status: "deleted" });
      });
      expect(await peek!).toEqual({ value: { kind: observer ? "unavailable" : "idle" } });
    }, 60_000);
  }
}

for (const observer of [true, false]) {
  test(`a session that still exists without the rows it points to still fails (observer=${observer})`, async () => {
    const noCursor = await seedSession();
    await shared.admin`delete from session_event_cursors where session_id = ${noCursor.session.id}`;
    await expect(peekAs(noCursor, observer)).rejects.toThrow("Session admission cursor is missing");

    const withoutRow = async (table: "session_turns" | "session_events") => {
      const seeded = await seedSession();
      const { turnId, triggerEventId } = await waitForAnswer(seeded);
      await shared.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`delete from ${tx(table)}
          where id = ${table === "session_turns" ? turnId : triggerEventId}`;
      });
      return seeded;
    };
    await expect(peekAs(await withoutRow("session_turns"), observer)).rejects.toThrow(
      "points to missing active turn",
    );
    await expect(peekAs(await withoutRow("session_events"), observer)).rejects.toThrow(
      "points to missing trigger",
    );
  }, 60_000);
}

test("every control read classifies a session missing from its workspace", async () => {
  const { grant, session } = await seedSession();
  const missing = crypto.randomUUID();
  const reads: Array<(db: Parameters<typeof evaluateSessionControl>[0]) => Promise<unknown>> = [
    (db) => evaluateSessionControl(db, grant.workspaceId, missing),
    (db) => evaluateSessionControls(db, grant.workspaceId, [session.id, missing]),
    (db) => evaluateSessionDiscoveryControls(db, grant.workspaceId, [missing]),
  ];
  for (const read of reads) {
    const error = await withWorkspaceRls(client.db, grant.workspaceId, read).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(SessionMissingFromWorkspaceError);
    // Callers and logs that know only the invariant error still see one.
    expect(error).toBeInstanceOf(SessionControlInvariantError);
    expect((error as Error).name).toBe("SessionControlInvariantError");
    expect((error as SessionMissingFromWorkspaceError).sessionId).toBe(missing);
  }
}, 60_000);
