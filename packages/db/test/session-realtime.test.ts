import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { and, asc, eq } from "drizzle-orm";

import {
  addSessionSystemUpdate,
  beginSessionRealtimeInTransaction,
  claimSessionRealtimeConnectionInTransaction,
  completeSessionRealtimeConnectionInTransaction,
  activateSessionRealtimeConnectionInTransaction,
  syncSessionRealtimeLedgerInTransaction,
  settleExpiredSessionRealtimeInTransaction,
  settleAgentCall,
  sessionRealtimeIsActiveInTransaction,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  endSessionRealtimeInTransaction,
  isSessionCompactionRequested,
  listOutstandingSessionSystemUpdates,
  mutateSessionControlInTransaction,
  peekSessionWork,
  renewSessionRealtimeInTransaction,
  requestSessionCompaction,
  saveComposerDraftInTransaction,
  SESSION_REALTIME_LEASE_MS,
  SessionRealtimeConflictError,
  submitHumanPromptInTransaction,
  withWorkspaceSessionActivityRls as withWorkspaceRls,
  withWorkspaceSubjectSessionActivityRls as withWorkspaceSubjectRls,
  type SessionActivityDatabase,
  type Database,
} from "../src/index";
import { mirrorSessionRealtimeContextInTransaction } from "../src/session-realtime-mirror";
import * as schema from "../src/schema";
import { selectSequencedSessionRows } from "../src/session-control/write-lock";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(30_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-realtime");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 16 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `realtime-account-${suffix}`,
    accountName: "Realtime lifecycle",
    workspaceExternalSource: "test",
    workspaceExternalId: `realtime-workspace-${suffix}`,
    workspaceName: "Realtime lifecycle",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  return {
    grant: {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId: grant.subjectId,
    },
    session,
  };
}

function owner(
  value: Fixture,
  overrides: Partial<{
    operationId: string;
    browserInstanceId: string;
    ownerKey: string;
  }> = {},
) {
  return {
    accountId: value.grant.accountId,
    workspaceId: value.grant.workspaceId,
    sessionId: value.session.id,
    operationId: overrides.operationId ?? crypto.randomUUID(),
    ownerSubjectId: value.grant.subjectId,
    browserInstanceId: overrides.browserInstanceId ?? `browser-${crypto.randomUUID()}`,
    ownerKey: overrides.ownerKey ?? `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
    model: "gpt-live-1-boulder-alpha" as const,
  };
}

async function begin(
  value: Fixture,
  input: ReturnType<typeof owner> & {
    incomingCall?: { callId: string; device: string; answered?: boolean };
  },
  options: { now?: Date; leaseMs?: number } = {},
) {
  return await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
    db.transaction((tx) =>
      beginSessionRealtimeInTransaction(tx as unknown as SessionActivityDatabase, {
        ...input,
        ...options,
      }),
    ),
  );
}

async function end(
  value: Fixture,
  input: ReturnType<typeof owner>,
  realtimeId: string,
  expectedVersion: number,
) {
  return await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
    db.transaction((tx) =>
      endSessionRealtimeInTransaction(tx as unknown as SessionActivityDatabase, {
        workspaceId: value.grant.workspaceId,
        sessionId: value.session.id,
        realtimeId,
        ownerSubjectId: input.ownerSubjectId,
        browserInstanceId: input.browserInstanceId,
        ownerKey: input.ownerKey,
        expectedVersion,
        reason: "user_stop",
      }),
    ),
  );
}

function claim(value: Fixture) {
  return claimSessionWorkForAttempt(client.db, value.grant.workspaceId, {
    sessionId: value.session.id,
    workflowId: `session-${value.session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
}

async function addPendingUpdate(value: Fixture) {
  const updateId = crypto.randomUUID();
  return await addSessionSystemUpdate(client.db, {
    accountId: value.grant.accountId,
    workspaceId: value.grant.workspaceId,
    sessionId: value.session.id,
    classification: "info",
    sourceId: updateId,
    dedupeKey: `realtime-update-${updateId}`,
    summary: "durable update during realtime",
    kind: "agent_message",
    payload: {
      type: "agent_message",
      text: "durable update during realtime",
      operationId: updateId,
    },
  });
}

async function expectConflict(
  promise: Promise<unknown>,
  code: SessionRealtimeConflictError["code"],
) {
  try {
    await promise;
    throw new Error(`Expected realtime conflict ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(SessionRealtimeConflictError);
    expect((error as SessionRealtimeConflictError).code).toBe(code);
  }
}

async function lifecycleRows(value: Fixture) {
  return await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
    db
      .select({
        type: schema.sessionEvents.type,
        payload: schema.sessionEvents.payload,
        sequence: schema.sessionEvents.sequence,
      })
      .from(schema.sessionEvents)
      .where(
        and(
          eq(schema.sessionEvents.workspaceId, value.grant.workspaceId),
          eq(schema.sessionEvents.sessionId, value.session.id),
        ),
      )
      .orderBy(asc(schema.sessionEvents.sequence)),
  );
}

async function waitForSessionLockWaiters(minimum: number): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const [row] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count
      from pg_stat_activity
      where datname = current_database()
        and pid <> pg_backend_pid()
        and wait_event_type = 'Lock'`;
    if ((row?.count ?? 0) >= minimum) return;
    await Bun.sleep(10);
  }
  throw new Error(`timed out waiting for ${minimum} session-row lock waiter(s)`);
}

async function withBlockedSession<T>(
  value: Fixture,
  run: (release: () => void) => Promise<T>,
): Promise<T> {
  let release!: () => void;
  let locked!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const ready = new Promise<void>((resolve) => {
    locked = resolve;
  });
  const blocker = shared.admin.begin(async (tx) => {
    await tx`select id from sessions where workspace_id = ${value.grant.workspaceId} and id = ${value.session.id} for update`;
    locked();
    await hold;
  });
  await ready;
  try {
    return await run(release);
  } finally {
    release();
    await blocker;
  }
}

describe("session realtime lifecycle (real PostgreSQL)", () => {
  test("ringing phones prepare independently, deliver the accepted opening first, and retire losers without call events", async () => {
    const value = await fixture();
    const callId = crypto.randomUUID();
    await shared.admin`insert into agent_calls(id, account_id, workspace_id, session_id, callee_subject_id, reason, ring_until)
      values (${callId}, ${value.grant.accountId}, ${value.grant.workspaceId}, ${value.session.id}, ${value.grant.subjectId}, 'Opening reason', now() + interval '40 seconds')`;
    const first = { ...owner(value), incomingCall: { callId, device: "phone-one" } };
    const second = { ...owner(value), incomingCall: { callId, device: "phone-two" } };
    const [one, two] = await Promise.all([begin(value, first), begin(value, second)]);
    expect(one.mode.state).toBe("preparing");
    expect(two.mode.state).toBe("preparing");
    expect(one.eventIds).toEqual([]);
    expect(
      await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
        sessionRealtimeIsActiveInTransaction(db, value.grant.workspaceId, value.session.id),
      ),
    ).toBe(false);
    await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      mirrorSessionRealtimeContextInTransaction(db, {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId,
        sessionId: value.session.id,
        sourceKind: "assistant_progress",
        sourceId: "during-ring",
        channel: "commentary",
        text: "Existing progress",
      }),
    );
    const pending =
      await shared.admin`select realtime_id, sequence, client_acked_at from session_realtime_entries where realtime_id in (${one.mode.id}, ${two.mode.id})`;
    expect(pending).toHaveLength(2);
    expect(pending.every((entry) => entry.sequence === 2 && entry.client_acked_at === null)).toBe(
      true,
    );
    const connectionProof = {
      ...first,
      realtimeId: one.mode.id,
      expectedVersion: one.mode.version,
      expectedConnectionEpoch: 1,
      operationId: crypto.randomUUID(),
      rotate: false,
      promotionMode: "staged" as const,
    };
    const claimed = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      claimSessionRealtimeConnectionInTransaction(db, connectionProof),
    );
    const activationProof = {
      ...connectionProof,
      connectionId: claimed.connection.id,
      connectionEpoch: 1,
    };
    const ready = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      completeSessionRealtimeConnectionInTransaction(db, {
        ...activationProof,
        sdpAnswer: "v=0\r\nm=audio 9 RTP/AVP 0\r\n",
      }),
    );
    expect(ready.connection.state).toBe("ready");
    await expect(
      withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
        activateSessionRealtimeConnectionInTransaction(db, activationProof),
      ),
    ).rejects.toThrow("not been accepted");
    await expect(
      withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
        syncSessionRealtimeLedgerInTransaction(db, {
          ...activationProof,
          providerStarted: { providerSessionId: "ring-test" },
        }),
      ),
    ).rejects.toThrow();
    await expect(
      begin(value, { ...first, incomingCall: { ...first.incomingCall, answered: true } }),
    ).rejects.toThrow("not answered");
    await settleAgentCall(client.db, {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId,
      callId,
      outcome: "answered",
      calleeSubjectId: value.grant.subjectId,
      answeredBy: "phone-one",
    });
    const accepted = await begin(value, {
      ...first,
      incomingCall: { ...first.incomingCall, answered: true },
    });
    expect(accepted.mode.state).toBe("active");
    expect(accepted.mode.id).toBe(one.mode.id);
    await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      activateSessionRealtimeConnectionInTransaction(db, {
        ...activationProof,
        expectedVersion: accepted.mode.version,
      }),
    );
    const released = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      syncSessionRealtimeLedgerInTransaction(db, {
        ...activationProof,
        expectedVersion: accepted.mode.version,
        providerStarted: { providerSessionId: "ring-test" },
      }),
    );
    expect(released.outbound.map((entry) => entry.payload.source)).toEqual([
      "agent_call",
      "assistant_progress",
    ]);
    const entries =
      await shared.admin`select sequence, payload->>'source' as source from session_realtime_entries where realtime_id=${one.mode.id} order by sequence`;
    expect(entries.map((entry) => entry.source)).toEqual(["agent_call", "assistant_progress"]);
    const [loser] =
      await shared.admin`select state from session_realtime_modes where id=${two.mode.id}`;
    expect(loser!.state).toBe("ended");
    const events = await lifecycleRows(value);
    expect(
      events
        .filter((event) => event.type.startsWith("session.realtime."))
        .map((event) => event.type),
    ).toEqual(["session.realtime.started"]);
    expect(
      (await begin(value, { ...first, incomingCall: { ...first.incomingCall, answered: true } }))
        .replay,
    ).toBe(true);
    await end(value, first, one.mode.id, accepted.mode.version);
  });

  test("declining a prepared mode emits no started or ended call event", async () => {
    const value = await fixture();
    const callId = crypto.randomUUID();
    await shared.admin`insert into agent_calls(id, account_id, workspace_id, session_id, callee_subject_id, reason, ring_until)
      values (${callId}, ${value.grant.accountId}, ${value.grant.workspaceId}, ${value.session.id}, ${value.grant.subjectId}, 'Opening reason', now() + interval '40 seconds')`;
    const input = { ...owner(value), incomingCall: { callId, device: "phone-one" } };
    const prepared = await begin(value, input);
    await settleAgentCall(client.db, {
      accountId: value.grant.accountId,
      workspaceId: value.grant.workspaceId,
      callId,
      outcome: "declined",
      calleeSubjectId: value.grant.subjectId,
    });
    expect((await end(value, input, prepared.mode.id, prepared.mode.version)).mode.state).toBe(
      "ended",
    );
    expect(
      (await lifecycleRows(value)).filter((event) => event.type.startsWith("session.realtime.")),
    ).toEqual([]);
  });

  test.each(["cancelled", "missed"] as const)(
    "%s closes a prepared provider connection without call lifecycle events",
    async (outcome) => {
      const value = await fixture();
      const callId = crypto.randomUUID();
      await shared.admin`insert into agent_calls(id, account_id, workspace_id, session_id, callee_subject_id, reason, ring_until)
      values (${callId}, ${value.grant.accountId}, ${value.grant.workspaceId}, ${value.session.id}, ${value.grant.subjectId}, 'Opening reason', now() + interval '40 seconds')`;
      const input = { ...owner(value), incomingCall: { callId, device: "phone" } };
      const prepared = await begin(value, input);
      const claimed = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
        claimSessionRealtimeConnectionInTransaction(db, {
          ...input,
          realtimeId: prepared.mode.id,
          expectedVersion: 1,
          operationId: crypto.randomUUID(),
          expectedConnectionEpoch: 1,
          rotate: false,
          promotionMode: "staged",
        }),
      );
      if (outcome === "missed")
        await shared.admin`update agent_calls set ring_until = now() - interval '10 seconds' where id=${callId}`;
      await settleAgentCall(client.db, {
        accountId: value.grant.accountId,
        workspaceId: value.grant.workspaceId,
        callId,
        outcome,
      });
      const [connection] =
        await shared.admin`select state from session_realtime_connections where id=${claimed.connection.id}`;
      expect(connection!.state).toBe("closed");
      expect(
        (await lifecycleRows(value)).filter((event) => event.type.startsWith("session.realtime.")),
      ).toEqual([]);
      expect((await begin(value, input)).mode.state).toBe("ended");
    },
  );

  test("an abandoned preparation expires without extending its lease or pausing chat work", async () => {
    const value = await fixture();
    const callId = crypto.randomUUID();
    await shared.admin`insert into agent_calls(id, account_id, workspace_id, session_id, callee_subject_id, reason, ring_until)
      values (${callId}, ${value.grant.accountId}, ${value.grant.workspaceId}, ${value.session.id}, ${value.grant.subjectId}, 'Opening reason', now() + interval '40 seconds')`;
    const input = { ...owner(value), incomingCall: { callId, device: "phone" } };
    const prepared = await begin(value, input);
    const renewed = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      renewSessionRealtimeInTransaction(db, {
        ...input,
        realtimeId: prepared.mode.id,
        expectedVersion: 1,
      }),
    );
    expect(renewed.mode.leaseExpiresAt).toBe(prepared.mode.leaseExpiresAt);
    await withWorkspaceRls(client.db, value.grant.workspaceId, async (db) => {
      const [row] = await selectSequencedSessionRows(db, value.grant.workspaceId, [
        value.session.id,
      ]);
      await settleExpiredSessionRealtimeInTransaction(
        db,
        row!,
        new Date(Date.parse(prepared.mode.leaseExpiresAt) + 1),
      );
    });
    const [ended] =
      await shared.admin`select state, end_reason from session_realtime_modes where id=${prepared.mode.id}`;
    expect(ended).toMatchObject({ state: "ended", end_reason: "lease_expired" });
    expect(
      (await lifecycleRows(value)).filter((event) => event.type.startsWith("session.realtime.")),
    ).toEqual([]);
  });
  test("starts, replays, renews, and ends one durable owner with ordered lifecycle events", async () => {
    const value = await fixture();
    const proof = owner(value);
    const started = await begin(value, proof);
    expect(started).toMatchObject({
      replay: false,
      workflowWakeRevision: null,
      mode: { state: "active", version: 1, connectionEpoch: 1 },
    });
    expect(started.eventIds).toHaveLength(1);

    const replay = await begin(value, proof);
    expect(replay.replay).toBe(true);
    expect(replay.mode.id).toBe(started.mode.id);
    expect(replay.eventIds).toEqual([]);

    const renewed = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      db.transaction((tx) =>
        renewSessionRealtimeInTransaction(tx as unknown as SessionActivityDatabase, {
          workspaceId: value.grant.workspaceId,
          sessionId: value.session.id,
          realtimeId: started.mode.id,
          ownerSubjectId: proof.ownerSubjectId,
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          expectedVersion: 1,
        }),
      ),
    );
    expect(renewed).toMatchObject({ replay: false, expired: false, mode: { version: 2 } });

    const ended = await end(value, proof, started.mode.id, 2);
    expect(ended.mode).toMatchObject({ state: "ended", version: 3, endReason: "user_stop" });
    expect(ended.workflowWakeRevision).toBeGreaterThan(0);
    expect(ended.eventIds).toHaveLength(1);

    const endReplay = await end(value, proof, started.mode.id, 2);
    expect(endReplay.replay).toBe(true);
    expect(endReplay.eventIds).toEqual([]);

    expect(
      (await lifecycleRows(value))
        .filter((event) => event.type.startsWith("session.realtime."))
        .map((event) => event.type),
    ).toEqual(["session.realtime.started", "session.realtime.ended"]);
  });

  test("fences owner and version changes and admits only one concurrent browser owner", async () => {
    const value = await fixture();
    const left = owner(value);
    const right = owner(value);
    const outcomes = await Promise.allSettled([begin(value, left), begin(value, right)]);
    const winner = outcomes.find(
      (outcome): outcome is PromiseFulfilledResult<Awaited<ReturnType<typeof begin>>> =>
        outcome.status === "fulfilled",
    );
    const loser = outcomes.find(
      (outcome): outcome is PromiseRejectedResult => outcome.status === "rejected",
    );
    expect(winner).toBeDefined();
    expect(loser).toBeDefined();
    expect(loser!.reason).toBeInstanceOf(SessionRealtimeConflictError);
    expect((loser!.reason as SessionRealtimeConflictError).code).toBe("REALTIME_ACTIVE");

    const winningProof = winner!.value.mode.operationId === left.operationId ? left : right;
    await expectConflict(
      end(
        value,
        { ...winningProof, ownerKey: `${winningProof.ownerKey}-wrong` },
        winner!.value.mode.id,
        1,
      ),
      "REALTIME_OWNER_MISMATCH",
    );
    await expectConflict(
      end(value, winningProof, winner!.value.mode.id, 99),
      "REALTIME_VERSION_CHANGED",
    );
  });

  test("a hang-up frees the chat at once; a client gone without hanging up holds it only until its lease ends", async () => {
    const value = await fixture();

    // Hang up, then call the same chat again from a relaunched app: a new
    // browser instance and owner key, as after a force-close.
    const hungUp = owner(value);
    const first = await begin(value, hungUp);
    await end(value, hungUp, first.mode.id, first.mode.version);
    const relaunched = owner(value);
    const startedAt = new Date();
    const second = await begin(value, relaunched, { now: startedAt });
    expect(second).toMatchObject({ replay: false, mode: { state: "active" } });
    expect(Date.parse(second.mode.leaseExpiresAt)).toBe(
      startedAt.getTime() + SESSION_REALTIME_LEASE_MS,
    );

    // That app is killed before it can hang up. Its call still holds the
    // chat (the server cannot tell a dead client from a live one on another
    // device) until its lease runs out with no heartbeat to renew it.
    const leaseEnd = startedAt.getTime() + SESSION_REALTIME_LEASE_MS;
    await expectConflict(
      begin(value, owner(value), { now: new Date(leaseEnd - 1) }),
      "REALTIME_ACTIVE",
    );
    const third = await begin(value, owner(value), { now: new Date(leaseEnd) });
    expect(third).toMatchObject({ replay: false, mode: { state: "active" } });
    expect(third.eventIds).toHaveLength(2);

    const rows = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      db
        .select({
          id: schema.sessionRealtimeModes.id,
          state: schema.sessionRealtimeModes.state,
          endReason: schema.sessionRealtimeModes.endReason,
        })
        .from(schema.sessionRealtimeModes)
        .where(eq(schema.sessionRealtimeModes.sessionId, value.session.id)),
    );
    expect(new Map(rows.map((row) => [row.id, [row.state, row.endReason]]))).toEqual(
      new Map([
        [first.mode.id, ["ended", "user_stop"]],
        [second.mode.id, ["ended", "lease_expired"]],
        [third.mode.id, ["active", null]],
      ]),
    );
  });

  test("allows queued human work but still requires active session control", async () => {
    const queued = await fixture();
    await withWorkspaceRls(client.db, queued.grant.workspaceId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as SessionActivityDatabase, {
          accountId: queued.grant.accountId,
          workspaceId: queued.grant.workspaceId,
          sessionId: queued.session.id,
          subjectId: queued.grant.subjectId,
          actor: { type: "human", subjectId: queued.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "queued prompt",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    await expect(begin(queued, owner(queued))).resolves.toMatchObject({
      mode: { state: "active" },
    });

    const paused = await fixture();
    await withWorkspaceRls(client.db, paused.grant.workspaceId, (db) =>
      db.transaction((tx) =>
        mutateSessionControlInTransaction(tx as unknown as SessionActivityDatabase, {
          accountId: paused.grant.accountId,
          workspaceId: paused.grant.workspaceId,
          sessionId: paused.session.id,
          actor: { type: "human", subjectId: paused.grant.subjectId },
          operationKey: crypto.randomUUID(),
          action: "pause",
        }),
      ),
    );
    await expectConflict(begin(paused, owner(paused)), "CONTROL_NOT_ACTIVE");
  });

  test("keeps composer, human Send, updates, and worker claims available during realtime", async () => {
    const value = await fixture();
    const proof = owner(value);
    await begin(value, proof);

    await expect(
      withWorkspaceSubjectRls(client.db, value.grant.workspaceId, value.grant.subjectId, (db) =>
        db.transaction((tx) =>
          saveComposerDraftInTransaction(tx as unknown as Database, {
            accountId: value.grant.accountId,
            workspaceId: value.grant.workspaceId,
            sessionId: value.session.id,
            subjectId: value.grant.subjectId,
            expectedRevision: 0,
            text: "blocked draft",
            resources: [],
            model: "scripted-model",
            reasoningEffort: "low",
            latencyMode: "standard",
          }),
        ),
      ),
    ).resolves.toMatchObject({ text: "blocked draft", revision: 1 });

    const submitted = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as SessionActivityDatabase, {
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId,
          sessionId: value.session.id,
          subjectId: value.grant.subjectId,
          actor: { type: "human", subjectId: value.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "allowed send",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    expect(submitted.turnId).toBeString();

    const update = await addPendingUpdate(value);
    expect(update).toMatchObject({ added: true, shouldWake: false, workflowWakeRevision: null });
    expect(
      await listOutstandingSessionSystemUpdates(
        client.db,
        value.grant.workspaceId,
        value.session.id,
      ),
    ).toHaveLength(1);
    expect(
      await peekSessionWork(client.db, value.grant.workspaceId, value.session.id),
    ).toMatchObject({ kind: "runnable" });
    await expect(claim(value)).resolves.toMatchObject({
      action: "claimed",
      turn: { id: submitted.turnId },
    });
  });

  test("human Steer uses its ordinary replacement semantics during realtime", async () => {
    const value = await fixture();
    const proof = owner(value);
    await begin(value, proof);
    const first = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as SessionActivityDatabase, {
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId,
          sessionId: value.session.id,
          subjectId: value.grant.subjectId,
          actor: { type: "human", subjectId: value.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "first direction",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    const replacement = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as SessionActivityDatabase, {
          accountId: value.grant.accountId,
          workspaceId: value.grant.workspaceId,
          sessionId: value.session.id,
          subjectId: value.grant.subjectId,
          actor: { type: "human", subjectId: value.grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "steer",
          text: "replacement direction",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
    );
    expect(replacement.queueVersion).toBeGreaterThan(first.queueVersion);
    await expect(claim(value)).resolves.toMatchObject({
      action: "claimed",
      turn: { id: replacement.turnId, prompt: "replacement direction" },
    });
  });

  test("claim and realtime admission serialize but both succeed", async () => {
    const value = await fixture();
    await requestSessionCompaction(client.db, value.grant.workspaceId, value.session.id);
    const proof = owner(value);

    await withBlockedSession(value, async (release) => {
      const ordinaryClaim = claim(value);
      await waitForSessionLockWaiters(1);
      const realtimeBegin = begin(value, proof);
      await waitForSessionLockWaiters(2);
      release();

      await expect(ordinaryClaim).resolves.toMatchObject({ action: "claimed" });
      await expect(realtimeBegin).resolves.toMatchObject({ mode: { state: "active" } });
    });
  });

  test("realtime admission does not defer already-pending maintenance", async () => {
    const value = await fixture();
    await requestSessionCompaction(client.db, value.grant.workspaceId, value.session.id);
    const proof = owner(value);

    await withBlockedSession(value, async (release) => {
      const realtimeBegin = begin(value, proof);
      await waitForSessionLockWaiters(1);
      const ordinaryClaim = claim(value);
      await waitForSessionLockWaiters(2);
      release();

      const started = await realtimeBegin;
      await expect(ordinaryClaim).resolves.toMatchObject({ action: "claimed" });
      expect(
        await isSessionCompactionRequested(client.db, value.grant.workspaceId, value.session.id),
      ).toBe(true);

      const ended = await end(value, proof, started.mode.id, started.mode.version);
      expect(ended.workflowWakeRevision).toBeGreaterThan(0);
    });
  });

  test("an expired lease ends durably under the claim lock and pending work is not lost", async () => {
    const value = await fixture();
    await addPendingUpdate(value);
    const proof = owner(value);
    const started = await begin(value, proof, {
      now: new Date(Date.now() - 10_000),
      leaseMs: 5_000,
    });

    await expect(claim(value)).resolves.toMatchObject({ action: "claimed" });
    const [row] = await withWorkspaceRls(client.db, value.grant.workspaceId, (db) =>
      db
        .select()
        .from(schema.sessionRealtimeModes)
        .where(eq(schema.sessionRealtimeModes.id, started.mode.id))
        .limit(1),
    );
    expect(row).toMatchObject({ state: "ended", endReason: "lease_expired", version: 2 });
    expect(
      (await lifecycleRows(value))
        .filter((event) => event.type.startsWith("session.realtime."))
        .map((event) => event.type),
    ).toEqual(["session.realtime.started", "session.realtime.ended"]);
  });
});
