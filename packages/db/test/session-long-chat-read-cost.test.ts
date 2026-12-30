// opengeni:test-bounds-tolerate-load: the bounds are rows read and policy probes
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import type { PromptCacheRequestFingerprint } from "@opengeni/contracts";
import { sql } from "drizzle-orm";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  isSessionStoppedSinceLastTurn,
  listModelUsageOwedSinceSettled,
  listSessionEventPage,
  recordModelCallFact,
} from "../src/index";
import { listSessionEventSlices } from "../src/session-event-slices";

setDefaultTimeout(180_000);

// These reads run per model call, per turn boundary or per page of a chat, so
// their cost must follow what they return, never how long the chat already is.
// Under the runtime role a condition reaches an index, or runs before the row
// policy's session lookup, only when it is leakproof. A `coalesce` around a
// subquery, a JSON operator in an `or`, or one ordered scan for rare types each
// turned a read of a few rows into a read of the whole chat. The work is
// counted in rows fetched and index probes, never in time.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
/** One long chat for every test that only reads it or appends to its end. */
let chat: Awaited<ReturnType<typeof longChat>>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("long-chat-read-cost");
  if (!acquired) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("PostgreSQL is required for the long chat read cost regression");
    }
    return;
  }
  shared = acquired;
  // One connection, so statistics flushes and plan caching stay on one backend.
  client = createDb(shared.appUrl, { max: 1 });
  chat = await longChat({ started: true, otherRows: OTHER_ROWS });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** Enough repeats to pass PostgreSQL's custom-plan trials and use its cached plan. */
const RUNS = 8;
const FILLER_EVENTS = 10_000;

/** Events and calls of the workspace's other chats, which set the planner's expectations. */
const OTHER_ROWS = 30_000;

async function longChat(input: { started: boolean; otherRows: number }) {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "long chat",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "long chat",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const base = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const newSession = () =>
    createSession(client.db, {
      ...base,
      initialMessage: "",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
  const session = await newSession();
  // What is rare in this chat is common in the workspace, as in a real
  // deployment: the planner then expects to meet it soon in this chat too, and
  // a read that scans until it does is the plan it picks.
  const other = await newSession();
  await shared.admin`
    insert into session_events (account_id, workspace_id, session_id, sequence, type, payload,
      created_at)
    select ${base.accountId}, ${base.workspaceId}, ${other.id}, n,
      (array['goal.set', 'goal.paused', 'goal.resumed', 'agent.model.usage',
        'turn.event.rejected_late'])[1 + n % 5],
      '{}'::jsonb, now() - interval '30 days'
    from generate_series(1, ${input.otherRows}::integer) n`;
  // Sequences continue the chat's cursor exactly, so every event is appended.
  let last = 0;
  const event = async (type: string, payload: Record<string, unknown> = {}) => {
    last += 1;
    await shared.admin`
      insert into session_events (account_id, workspace_id, session_id, sequence, type, payload)
      values (${base.accountId}, ${base.workspaceId}, ${session.id}, ${last}, ${type},
        ${shared.admin.json(payload as never)})`;
    return last;
  };
  const goalSet = await event("goal.set");
  const goalPaused = await event("goal.paused");
  await event("session.status.changed", { reason: "stopped", operationId: "before" });
  // Every fifth event is a status change; the rest is streamed text. A fifth
  // of the chat happened today.
  await shared.admin`
    insert into session_events (account_id, workspace_id, session_id, sequence, type, payload,
      created_at)
    select ${base.accountId}, ${base.workspaceId}, ${session.id}, ${last}::integer + n,
      case when n % 5 = 0 then 'session.status.changed' else 'agent.message.delta' end,
      jsonb_build_object('status', 'running', 'text', 'fragment'),
      now() - case when n <= ${FILLER_EVENTS * 0.8}::integer then interval '10 days'
        else interval '0' end
    from generate_series(1, ${FILLER_EVENTS}::integer) n`;
  last += FILLER_EVENTS;
  if (input.started) await event("turn.started");
  const goalResumed = await event("goal.resumed");
  await shared.admin`analyze session_events`;
  return {
    ...base,
    sessionId: session.id,
    otherSessionId: other.id,
    event,
    goals: [goalSet, goalPaused, goalResumed],
  };
}

/** Rows fetched from a table and index probes on `sessions` (the row policy). */
async function work(table: string): Promise<{ rows: number; policyProbes: number }> {
  await client.db.execute(sql`select pg_stat_force_next_flush()`);
  // The admin connection seeds and deletes rows between measurements; its counts must not land in the next one.
  await shared.admin`select pg_stat_force_next_flush()`;
  await Bun.sleep(50);
  const stats = await shared.admin<{ relname: string; rows: string; probes: string }[]>`
    select relname, (coalesce(idx_tup_fetch, 0) + seq_tup_read)::text as rows,
      (coalesce(idx_scan, 0) + seq_scan)::text as probes
    from pg_stat_user_tables where schemaname = 'public' and relname in (${table}, 'sessions')`;
  const of = (name: string) => stats.find((row) => row.relname === name)!;
  return { rows: Number(of(table).rows), policyProbes: Number(of("sessions").probes) };
}

/** Work per run of a read repeated on one connection; `prepare` runs before each read, uncounted. */
async function costPerRun(
  table: string,
  read: () => Promise<void>,
  prepare: () => Promise<void> = async () => {},
) {
  const total = { rows: 0, policyProbes: 0 };
  for (let run = 0; run < RUNS; run += 1) {
    await prepare();
    const before = await work(table);
    await read();
    const after = await work(table);
    total.rows += after.rows - before.rows;
    total.policyProbes += after.policyProbes - before.policyProbes;
  }
  return {
    rows: total.rows / RUNS,
    policyProbes: total.policyProbes / RUNS,
  };
}

test("the Stop hold reads only status events after the newest started turn", async () => {
  if (!shared) return;
  const read = (stopped: boolean) => async () =>
    expect(await isSessionStoppedSinceLastTurn(client.db, chat.workspaceId, chat.sessionId)).toBe(
      stopped,
    );
  expect((await costPerRun("session_events", read(false))).rows).toBeLessThan(20);
  // The Stop before that turn does not count, nor does another status after it.
  await chat.event("session.status.changed", { status: "idle" });
  await read(false)();
  await chat.event("session.status.changed", { reason: "stopped", operationId: "after" });
  expect((await costPerRun("session_events", read(true))).rows).toBeLessThan(20);
});

test("a chat with no started turn yet still finds its Stop", async () => {
  if (!shared) return;
  const unstarted = await longChat({ started: false, otherRows: 1 });
  expect(
    await isSessionStoppedSinceLastTurn(client.db, unstarted.workspaceId, unstarted.sessionId),
  ).toBe(true);
});

test("a page of named event types reads those types, not the events between them", async () => {
  if (!shared) return;
  const types = ["goal.set", "goal.paused", "goal.resumed"] as const;
  for (const payloadMode of ["summary", "none", "full"] as const) {
    for (const direction of ["after", "before"] as const) {
      const cost = await costPerRun("session_events", async () => {
        const page = await listSessionEventPage(client.db, chat.workspaceId, chat.sessionId, {
          includeTypes: [...types],
          direction,
          ...(direction === "before" ? { before: 40_000 } : {}),
          limit: 50,
          payloadMode,
          excludeUnclaimedHumanPrompts: true,
        });
        expect(page.hasMore).toBe(false);
        expect(page.events.map((event) => event.sequence)).toEqual(chat.goals);
      });
      expect(cost.rows, `${payloadMode} ${direction}`).toBeLessThan(40);
    }
  }
  for (const direction of ["after", "before"] as const) {
    const cost = await costPerRun("session_events", async () => {
      const page = await listSessionEventSlices(client.db, chat.workspaceId, chat.sessionId, {
        includeTypes: [...types],
        direction,
        ...(direction === "before" ? { before: 40_000 } : {}),
      });
      expect(page.hasMore).toBe(false);
      expect(page.events.map((event) => event.sequence)).toEqual(chat.goals);
    });
    expect(cost.rows, `slices ${direction}`).toBeLessThan(40);
  }
});

test("pages of common and rare types merge in sequence order and continue exactly", async () => {
  if (!shared) return;
  const stored = await shared.admin<{ sequence: number }[]>`
    select sequence from session_events where session_id = ${chat.sessionId}
      and type in ('session.status.changed', 'goal.set', 'goal.resumed')
    order by sequence`;
  const expected = stored.map((row) => row.sequence);
  const pageOf = (options: Parameters<typeof listSessionEventPage>[3]) =>
    listSessionEventPage(client.db, chat.workspaceId, chat.sessionId, {
      includeTypes: ["session.status.changed", "goal.set", "goal.resumed"],
      payloadMode: "summary",
      limit: 200,
      ...options,
    });
  const first = await pageOf({ after: 0 });
  expect(first.events.map((event) => event.sequence)).toEqual(expected.slice(0, 200));
  const second = await pageOf({ after: first.nextAfter! });
  expect(second.events.map((event) => event.sequence)).toEqual(expected.slice(200, 400));
  const tail = await pageOf({ before: 40_000, direction: "before" });
  expect(tail.events.map((event) => event.sequence)).toEqual(expected.slice(-200));
});

test("owed settlements check the row policy for usage events only", async () => {
  if (!shared) return;
  const cost = await costPerRun("session_events", async () => {
    const { owed } = await listModelUsageOwedSinceSettled(client.db, chat.workspaceId, {
      sessionId: chat.sessionId,
      since: new Date(Date.now() - 24 * 60 * 60 * 1000),
    });
    expect(owed).toEqual([]);
  });
  // The window holds thousands of events; the read passes none of the others.
  expect(cost.rows).toBeLessThan(20);
  expect(cost.policyProbes).toBeLessThan(20);
});

test("recording a call after a model switch does not read the earlier model's calls", async () => {
  if (!shared) return;
  const earlier = 5_000;
  const start = Date.UTC(2026, 0, 1);
  for (const calls of [
    { sessionId: chat.sessionId, model: "earlier-model", count: earlier },
    { sessionId: chat.otherSessionId, model: "later-model", count: OTHER_ROWS },
  ]) {
    await shared.admin`
      insert into model_call_facts (account_id, workspace_id, session_id, turn_id, source_key,
        provider, provider_api, model, billing_path, priced_cost_micros, input_tokens,
        cached_tokens, occurred_at)
      select ${chat.accountId}, ${chat.workspaceId}, ${calls.sessionId}, gen_random_uuid(), n::text,
        'anthropic', 'messages', ${calls.model}, 'external', 0, 1000, 900,
        ${new Date(start)}::timestamptz + n * interval '1 second'
      from generate_series(1, ${calls.count}::integer) n`;
  }
  await shared.admin`analyze model_call_facts`;
  let at = start + (earlier + 10) * 1000;
  // Every call sends the same request, so nothing about it explains a miss.
  const request: PromptCacheRequestFingerprint = {
    v: 1,
    tools: "a".repeat(16),
    system: "b".repeat(16),
    items: 1,
    history: [[1, "c".repeat(16)]],
  };
  const record = async (cachedTokens = 199_000) => {
    at += 1000;
    const fact = await recordModelCallFact(client.db, {
      accountId: chat.accountId,
      workspaceId: chat.workspaceId,
      sessionId: chat.sessionId,
      turnId: crypto.randomUUID(),
      sourceKey: crypto.randomUUID(),
      provider: "anthropic",
      providerApi: "messages",
      model: "later-model",
      billingPath: "external",
      pricedCostMicros: 0,
      inputTokens: 200_000,
      cachedTokens,
      occurredAt: new Date(at),
      promptCache: { request },
    });
    return fact.promptCacheDiagnostics?.warmMiss;
  };
  // The model's first call has no predecessor to stop at.
  const first = await costPerRun(
    "model_call_facts",
    async () => {
      expect(await record()).toBeUndefined();
    },
    async () => {
      await shared.admin`delete from model_call_facts
        where session_id = ${chat.sessionId} and model = 'later-model'`;
    },
  );
  expect(first.rows).toBeLessThan(50);
  const next = await costPerRun("model_call_facts", async () => {
    expect(await record()).toBeUndefined();
  });
  expect(next.rows).toBeLessThan(50);
  // An unexplained partial miss also compares with the model's first call, and
  // only that read can tell that the call got no more than the shared prefix.
  const miss = await costPerRun("model_call_facts", async () => {
    expect((await record(100_000))?.class).toBe("shared_prefix_only");
    expect(await record()).toBeUndefined();
  });
  expect(miss.rows).toBeLessThan(50);
});
