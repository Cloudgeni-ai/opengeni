import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  listModelUsageOwedSinceSettled,
  listOwedModelUsageSettlements,
  markModelUsageSettled,
} from "../src/index";

setDefaultTimeout(180_000);

// Owed model usage settlement runs at every idle, failure and worker-death
// boundary of every session, and before each attempt's first model request.
// It is a best-effort repair, so its cost must depend on the session's own
// recorded responses, never on how many ledger rows the deployment holds.
// Under the runtime role's row-level security PostgreSQL uses a join clause as
// an index condition only when it is leakproof; a completion key read out of
// the event's JSON is not, which turned each anti-join into a scan of every
// usage row (with its row policy) per event. These tests run the real read
// as the runtime role, with and without generic plans, over a large ledger.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
const LEDGER_ROWS = 100_000;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("owed-model-usage-settlements");
  if (!acquired) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("PostgreSQL is required for the owed settlement plan regression");
    }
    return;
  }
  shared = acquired;
  // One connection, so statistics flushes and plan caching stay on one backend.
  client = createDb(shared.appUrl, { max: 1 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function scope() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "owed settlements",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "owed settlements",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, sessionId: session.id };
}
type Scope = Awaited<ReturnType<typeof scope>>;

function usagePayload(sourceKey: string, completionKey: string) {
  return {
    sourceKey,
    model: "scripted-model",
    inputTokens: 10,
    outputTokens: 2,
    settlement: { version: 1, charges: { completionKey } },
  };
}

async function insertEvent(
  seed: postgres.Sql,
  base: Scope,
  event: {
    turnId: string;
    type: "agent.model.usage" | "turn.event.rejected_late";
    association: "current" | "late_rejected";
    payload: unknown;
    createdAt?: Date;
  },
): Promise<string> {
  const createdAt = event.createdAt ?? new Date();
  const [row] = await seed<{ id: string }[]>`
    insert into session_events (
      account_id, workspace_id, session_id, turn_id, turn_association,
      sequence, type, payload, occurred_at, created_at
    ) values (
      ${base.accountId}, ${base.workspaceId}, ${base.sessionId}, ${event.turnId},
      ${event.association},
      (select coalesce(max(sequence), 0) + 1 from session_events
        where workspace_id = ${base.workspaceId} and session_id = ${base.sessionId}),
      ${event.type}, ${seed.json(event.payload as never)}, ${createdAt}, ${createdAt}
    ) returning id`;
  return row!.id;
}

async function seedSession() {
  const base = await scope();
  // Seed on a connection of its own and close it: a backend reports its
  // table statistics on exit, so the scans below count only the reads.
  const seed = postgres(shared.adminUrl, { max: 1 });
  const turnId = crypto.randomUUID();
  const current = (sourceKey: string, completionKey: string, createdAt?: Date) =>
    insertEvent(seed, base, {
      turnId,
      type: "agent.model.usage",
      association: "current",
      payload: usagePayload(sourceKey, completionKey),
      ...(createdAt ? { createdAt } : {}),
    });
  const key = (name: string) => `${base.sessionId}:${name}`;
  const settledByUsage = await current("usage-settled", key("usage-settled"));
  const settledByCredit = await current("credit-settled", key("credit-settled"));
  const owed = await current("owed", key("owed"));
  const owedYesterday = await current(
    "owed-yesterday",
    key("owed-yesterday"),
    new Date(Date.now() - 2 * 24 * 60 * 60 * 1000),
  );
  // A usage event that is not the turn's current record is not owed itself.
  await insertEvent(seed, base, {
    turnId,
    type: "agent.model.usage",
    association: "late_rejected",
    payload: usagePayload("late", key("late")),
  });
  // A fenced attempt's usage is owed through its rejected audit row.
  const rejected = await insertEvent(seed, base, {
    turnId,
    type: "turn.event.rejected_late",
    association: "late_rejected",
    payload: {
      rejectedType: "agent.model.usage",
      rejectedPayload: usagePayload("rejected", key("rejected")),
    },
  });

  // A large ledger of the same account and session, as in production: every
  // row is visible to the runtime role and passes its row policy.
  await seed`
    insert into usage_events (
      account_id, workspace_id, session_id, event_type, quantity, unit,
      idempotency_key, occurred_at, recorded_at
    )
    select ${base.accountId}, ${base.workspaceId}, ${base.sessionId}, 'model.tokens', n, 'count',
      ${base.sessionId} || ':history:' || n::text, now(), now()
    from generate_series(1, ${LEDGER_ROWS}::integer) fixture(n)`;
  await seed`
    insert into usage_events (
      account_id, workspace_id, session_id, event_type, quantity, unit,
      idempotency_key, occurred_at, recorded_at
    ) values (
      ${base.accountId}, ${base.workspaceId}, ${base.sessionId}, 'model.tokens', 1, 'count',
      ${key("usage-settled")}, now(), now()
    )`;
  await seed`
    insert into credit_ledger_entries (
      account_id, workspace_id, type, amount_micros, source_type, source_id, idempotency_key
    )
    select ${base.accountId}, ${base.workspaceId}, 'adjustment', 1, 'test', n::text,
      ${base.sessionId} || ':credit-history:' || n::text
    from generate_series(1, ${LEDGER_ROWS / 4}::integer) fixture(n)`;
  await seed`
    insert into credit_ledger_entries (
      account_id, workspace_id, type, amount_micros, source_type, source_id, idempotency_key
    ) values (
      ${base.accountId}, ${base.workspaceId}, 'adjustment', 1, 'test', 'settled',
      ${key("credit-settled")}
    )`;
  await seed`analyze usage_events`;
  await seed`analyze credit_ledger_entries`;
  await seed`analyze session_events`;
  await seed.end();
  return {
    base,
    ids: { settledByUsage, settledByCredit, owed, owedYesterday, rejected },
  };
}

type Seeded = Awaited<ReturnType<typeof seedSession>>;

/** Sequential scans of the ledger tables by this database since the last call. */
async function ledgerSequentialScans(db: ReturnType<typeof createDb>): Promise<number> {
  // Statistics reach shared memory when the backend goes idle; ask the
  // runtime connection to flush on its next idle instead of waiting for it.
  await db.db.execute(sql`select pg_stat_force_next_flush()`);
  await Bun.sleep(50);
  const [row] = await shared.admin<{ scans: string }[]>`
    select coalesce(sum(seq_scan), 0)::text as scans from pg_stat_user_tables
    where relname in ('usage_events', 'credit_ledger_entries')`;
  return Number(row!.scans);
}

async function expectOwed(db: ReturnType<typeof createDb>, seeded: Seeded) {
  const { base, ids } = seeded;
  const all = await listOwedModelUsageSettlements(db.db, base.workspaceId, {
    sessionId: base.sessionId,
  });
  expect(all.map((row) => [row.id, row.rejected])).toEqual([
    [ids.owed, false],
    [ids.owedYesterday, false],
    [ids.rejected, true],
  ]);
  // The audit row's usage payload is unwrapped for settlement.
  expect(all[2]!.payload).toEqual(
    usagePayload("rejected", `${base.sessionId}:rejected`) as unknown as (typeof all)[2]["payload"],
  );
  const recent = await sweep(db, base);
  expect(recent.owed.map((row) => row.id)).toEqual([ids.owed, ids.rejected]);
}

const sweep = (db: ReturnType<typeof createDb>, base: Scope) =>
  listModelUsageOwedSinceSettled(db.db, base.workspaceId, {
    sessionId: base.sessionId,
    since: new Date(Date.now() - 24 * 60 * 60 * 1000),
  });

test("owed settlements probe the ledger by key under runtime RLS instead of scanning it", async () => {
  if (!shared) return;
  const seeded = await seedSession();
  // Warm the connection's statement cache past PostgreSQL's custom-plan
  // trials, so both the custom and the cached generic plan are exercised.
  const before = await ledgerSequentialScans(client);
  for (let run = 0; run < 8; run += 1) await expectOwed(client, seeded);
  expect(await ledgerSequentialScans(client)).toBe(before);
});

test("owed settlements stay key probes when the connection always uses generic plans", async () => {
  if (!shared) return;
  const seeded = await seedSession();
  const database = new URL(shared.appUrl).pathname.slice(1);
  await shared.admin.unsafe(
    `alter database "${database.replaceAll('"', '""')}" set plan_cache_mode = force_generic_plan`,
  );
  const generic = createDb(shared.appUrl, { max: 1 });
  try {
    const [mode] = await generic.db.execute<{ plan_cache_mode: string }>(
      sql`select current_setting('plan_cache_mode') as plan_cache_mode`,
    );
    expect(mode?.plan_cache_mode).toBe("force_generic_plan");
    const before = await ledgerSequentialScans(generic);
    for (let run = 0; run < 3; run += 1) await expectOwed(generic, seeded);
    expect(await ledgerSequentialScans(generic)).toBe(before);
  } finally {
    await generic.close();
    await shared.admin.unsafe(
      `alter database "${database.replaceAll('"', '""')}" reset plan_cache_mode`,
    );
  }
});

test("a sweep after a settled one reads only what the session recorded since", async () => {
  if (!shared) return;
  const base = await scope();
  const seed = postgres(shared.adminUrl, { max: 1 });
  const usage = (name: string) =>
    insertEvent(seed, base, {
      turnId: crypto.randomUUID(),
      type: "agent.model.usage",
      association: "current",
      payload: usagePayload(name, `${base.sessionId}:${name}`),
    });
  const mark = (through: number) =>
    markModelUsageSettled(client.db, base.workspaceId, { sessionId: base.sessionId, through });
  try {
    const first = await usage("first");
    const second = await usage("second");
    const swept = await sweep(client, base);
    expect(swept.owed.map((row) => row.id)).toEqual([first, second]);
    // Nothing is taken as settled until the caller says so.
    expect(await sweep(client, base)).toEqual(swept);

    // Recorded after the list was read, so not covered by the mark.
    const third = await usage("third");
    await mark(swept.through);
    const next = await sweep(client, base);
    expect(next.owed.map((row) => row.id)).toEqual([third]);
    await mark(next.through);
    expect((await sweep(client, base)).owed).toEqual([]);

    // A slower sweep that read less never takes the mark back.
    await mark(swept.through);
    expect((await sweep(client, base)).owed).toEqual([]);

    // Attempt, turn and whole-session reads don't use the mark.
    const all = await listOwedModelUsageSettlements(client.db, base.workspaceId, {
      sessionId: base.sessionId,
    });
    expect(all.map((row) => row.id)).toEqual([first, second, third]);
  } finally {
    await seed.end();
  }
});

test("an event committed while a sweep reads its list stays for the next one", async () => {
  if (!shared) return;
  const base = await scope();
  const seed = postgres(shared.adminUrl, { max: 1 });
  const usage = (name: string) =>
    insertEvent(seed, base, {
      turnId: crypto.randomUUID(),
      type: "agent.model.usage",
      association: "current",
      payload: usagePayload(name, `${base.sessionId}:${name}`),
    });
  // The list, with its snapshot taken, waits at the first ledger row it finds.
  const gate = 7_140_114;
  try {
    await usage("settled");
    await seed`
      insert into usage_events (
        account_id, workspace_id, session_id, event_type, quantity, unit,
        idempotency_key, occurred_at, recorded_at
      ) values (
        ${base.accountId}, ${base.workspaceId}, ${base.sessionId}, 'model.tokens', 1, 'count',
        ${`${base.sessionId}:settled`}, now(), now()
      )`;
    await seed.unsafe(`
      create policy wait_at_gate on usage_events as restrictive for select
        using (pg_advisory_xact_lock_shared(${gate})::text = '')`);
    await seed`select pg_advisory_lock(${gate})`;
    const reading = sweep(client, base);
    let waiting = false;
    for (let attempt = 0; attempt < 500 && !waiting; attempt++) {
      await Bun.sleep(10);
      const [row] = await seed<{ waiting: boolean }[]>`
        select exists (
          select 1 from pg_locks
          where locktype = 'advisory' and objid = ${gate} and not granted
        ) as waiting`;
      waiting = row!.waiting;
    }
    expect(waiting).toBe(true);
    const late = await usage("late");
    await seed`select pg_advisory_unlock(${gate})`;
    const swept = await reading;
    expect(swept.owed).toEqual([]);

    await markModelUsageSettled(client.db, base.workspaceId, {
      sessionId: base.sessionId,
      through: swept.through,
    });
    expect((await sweep(client, base)).owed.map((row) => row.id)).toEqual([late]);
  } finally {
    await seed.unsafe("drop policy if exists wait_at_gate on usage_events");
    await seed.end();
  }
});

test("a sweep without a mark settles a response whose sequence is below the window's earliest event", async () => {
  if (!shared) return;
  // An event's created_at is the start of the transaction that appended it,
  // and its sequence is taken later, under the session's cursor lock. A
  // writer that started first but took the lock second has the higher
  // sequence and the earlier created_at, so the window's earliest event by
  // time is not its lowest sequence.
  const base = await scope();
  const seed = postgres(shared.adminUrl, { max: 1 });
  const usage = (name: string, createdAt: Date) =>
    insertEvent(seed, base, {
      turnId: crypto.randomUUID(),
      type: "agent.model.usage",
      association: "current",
      payload: usagePayload(name, `${base.sessionId}:${name}`),
      createdAt,
    });
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
  try {
    // Before the window, so neither main's sweep nor this one owes it.
    await usage("before-window", hoursAgo(30));
    const lowerSequence = await usage("lower-sequence", hoursAgo(23));
    const earlierCreated = await usage("earlier-created", hoursAgo(23.5));
    const swept = await sweep(client, base);
    expect(swept.owed.map((row) => row.id)).toEqual([lowerSequence, earlierCreated]);

    await markModelUsageSettled(client.db, base.workspaceId, {
      sessionId: base.sessionId,
      through: swept.through,
    });
    expect((await sweep(client, base)).owed).toEqual([]);
  } finally {
    await seed.end();
  }
});

test("a sweep without a mark settles a response appended with later events of its transaction", async () => {
  if (!shared) return;
  // Events appended by one transaction share its created_at, so the window's
  // earliest event by time may be any of them.
  const base = await scope();
  const seed = postgres(shared.adminUrl, { max: 1 });
  const appendedAt = new Date(Date.now() - 23 * 60 * 60 * 1000);
  const event = (name: string) =>
    insertEvent(seed, base, {
      turnId: crypto.randomUUID(),
      type: "agent.model.usage",
      association: "current",
      payload: usagePayload(name, `${base.sessionId}:${name}`),
      createdAt: appendedAt,
    });
  try {
    const owed = await event("owed");
    const siblings = [];
    for (let index = 0; index < 20; index += 1) siblings.push(await event(`sibling-${index}`));
    // Settled, so only the first is owed; the earliest-by-time pick is free
    // to land on any of them.
    await seed`
      insert into usage_events (
        account_id, workspace_id, session_id, event_type, quantity, unit,
        idempotency_key, occurred_at, recorded_at
      )
      select ${base.accountId}, ${base.workspaceId}, ${base.sessionId}, 'model.tokens', 1, 'count',
        ${base.sessionId} || ':sibling-' || n::text, now(), now()
      from generate_series(0, 19) fixture(n)`;
    // Move the first row after its siblings in storage (a new row version, as
    // after any update that changes an indexed column), so the tied rows'
    // physical order disagrees with their sequence.
    await seed`
      update session_events set client_event_id = ${`moved-${crypto.randomUUID()}`}
      where workspace_id = ${base.workspaceId} and session_id = ${base.sessionId}
        and id = ${owed}`;
    const swept = await sweep(client, base);
    expect(swept.owed.map((row) => row.id)).toEqual([owed]);
  } finally {
    await seed.end();
  }
});

test("a mark inside the window bounds the sweep by sequence, whatever the creation times", async () => {
  if (!shared) return;
  const base = await scope();
  const seed = postgres(shared.adminUrl, { max: 1 });
  const usage = (name: string, createdAt: Date) =>
    insertEvent(seed, base, {
      turnId: crypto.randomUUID(),
      type: "agent.model.usage",
      association: "current",
      payload: usagePayload(name, `${base.sessionId}:${name}`),
      createdAt,
    });
  const hoursAgo = (hours: number) => new Date(Date.now() - hours * 60 * 60 * 1000);
  const mark = (through: number) =>
    markModelUsageSettled(client.db, base.workspaceId, { sessionId: base.sessionId, through });
  try {
    await usage("checked", hoursAgo(2));
    await mark((await sweep(client, base)).through);
    // After the mark by sequence, with the later one created first.
    const lowerSequence = await usage("lower-sequence", hoursAgo(1));
    const earlierCreated = await usage("earlier-created", hoursAgo(1.5));
    // After the mark by sequence but created before the window: not owed,
    // as on a sweep that reads only the window.
    await usage("created-before-window", hoursAgo(25));
    const swept = await sweep(client, base);
    expect(swept.owed.map((row) => row.id)).toEqual([lowerSequence, earlierCreated]);
    await mark(swept.through);
    expect((await sweep(client, base)).owed).toEqual([]);
  } finally {
    await seed.end();
  }
});

test("a first sweep of a session older than the window reads the window, not the session's past", async () => {
  if (!shared) return;
  const base = await scope();
  const seed = postgres(shared.adminUrl, { max: 1 });
  const PAST = 5_000;
  const WINDOW = 200;
  try {
    // The session and its responses are from ten days ago and settled.
    await seed`
      update session_events set created_at = now() - interval '11 days'
      where workspace_id = ${base.workspaceId} and session_id = ${base.sessionId}`;
    const [cursor] = await seed<{ last: number }[]>`
      select coalesce(max(sequence), 0)::integer as last from session_events
      where workspace_id = ${base.workspaceId} and session_id = ${base.sessionId}`;
    const last = cursor!.last;
    await seed`
      insert into session_events (
        account_id, workspace_id, session_id, turn_id, turn_association,
        sequence, type, payload, occurred_at, created_at
      )
      select ${base.accountId}, ${base.workspaceId}, ${base.sessionId}, ${crypto.randomUUID()},
        'current', ${last}::integer + n, 'agent.model.usage',
        jsonb_build_object('sourceKey', 'past-' || n, 'settlement', jsonb_build_object(
          'version', 1, 'charges', jsonb_build_object('completionKey',
            ${base.sessionId} || ':past-' || n))),
        now() - interval '10 days', now() - interval '10 days'
      from generate_series(1, ${PAST}::integer) n`;
    await seed`
      insert into usage_events (
        account_id, workspace_id, session_id, event_type, quantity, unit,
        idempotency_key, occurred_at, recorded_at
      )
      select ${base.accountId}, ${base.workspaceId}, ${base.sessionId}, 'model.tokens', 1, 'count',
        ${base.sessionId} || ':past-' || n, now(), now()
      from generate_series(1, ${PAST}::integer) n`;
    // Today: other events and one owed response.
    await seed`
      insert into session_events (
        account_id, workspace_id, session_id, sequence, type, payload, created_at
      )
      select ${base.accountId}, ${base.workspaceId}, ${base.sessionId},
        ${last + PAST}::integer + n, 'agent.message.delta', '{}'::jsonb, now() - interval '1 hour'
      from generate_series(1, ${WINDOW}::integer) n`;
    const owed = await insertEvent(seed, base, {
      turnId: crypto.randomUUID(),
      type: "agent.model.usage",
      association: "current",
      payload: usagePayload("today", `${base.sessionId}:today`),
    });
    await seed`analyze session_events`;
    // A backend reports its table statistics on exit, so close the seeding
    // connection: the count below then holds only the sweeps' reads.
    await seed.end();

    const rowsRead = async (db: ReturnType<typeof createDb>) => {
      await db.db.execute(sql`select pg_stat_force_next_flush()`);
      await Bun.sleep(50);
      const [row] = await shared.admin<{ rows: string }[]>`
        select (coalesce(idx_tup_fetch, 0) + seq_tup_read)::text as rows
        from pg_stat_user_tables where relname = 'session_events'`;
      return Number(row!.rows);
    };
    // A fresh connection within PostgreSQL's custom-plan trials: this test's
    // statistics hold one dominant session, unlike a deployment, and a plan
    // cached for them would decide instead of the read's shape.
    const reader = createDb(shared.appUrl, { max: 1 });
    try {
      const runs = 4;
      const before = await rowsRead(reader);
      for (let run = 0; run < runs; run += 1) {
        expect((await sweep(reader, base)).owed.map((row) => row.id)).toEqual([owed]);
      }
      // The window's events (counted about twice by the statistics), and
      // none of the session's past responses.
      expect(((await rowsRead(reader)) - before) / runs).toBeLessThan(WINDOW * 3);
    } finally {
      await reader.close();
    }
  } finally {
    await seed.end();
  }
});
