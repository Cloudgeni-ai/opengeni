// Many children of one chat finish at about the same time while that chat goes
// on working: it opens another child, runs a Code Mode call and writes events.
// A finishing child must not hold its parent's rows while it settles itself;
// it needs them only for the one short transaction that hands the result over.
// Real PostgreSQL in the production RLS posture.
//
// `OPENGENI_CHILD_COMPLETIONS=100` runs it as a benchmark and prints the waits.
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import {
  addSessionSystemUpdateWithSourceMutation,
  appendSessionEventsForTurnAttempt,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  type Database,
  getSessionSystemUpdateOutboxByDedupeKey,
  initializeSessionStartAtomically,
  listSessionEvents,
  markSessionSystemUpdateOutboxDeliveredInTransaction,
  persistAttemptToolCatalog,
  recordConsumedChildAnswers,
  sessionSystemUpdateOutboxKindPayload,
  settleSessionIdleWithParentOutbox,
  submitCodemodeOperation,
} from "@opengeni/db";
import type { EventBus } from "@opengeni/events";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  keepChildResultReportedOnce,
  reportChildResultAtTurnEnd,
} from "../src/activities/agent-turn/turn-end-child-result";
import { notifyParentOfChildIdle, type NotifyServices } from "../src/activities/parent-wake";

setDefaultTimeout(180_000);

const BENCHMARK = Number(process.env.OPENGENI_CHILD_COMPLETIONS ?? 0);
const CHILDREN = BENCHMARK || 12;

let fixture: RestrictedRuntimeTestDatabase;
/** The workers that finish the children, and the process the parent's calls run in. */
let workers: ReturnType<typeof createDb>;
let app: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("child-completions");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  fixture = acquired;
  workers = createDb(fixture.appUrl, { searchPath: fixture.schema, max: 100 });
  app = createDb(fixture.appUrl, { searchPath: fixture.schema, max: 20 });
}, 180_000);

afterAll(async () => {
  await app?.close();
  await workers?.close();
  await fixture?.release();
}, 60_000);

type Turn = Awaited<ReturnType<typeof runningTurn>>;

async function openChat(parent?: Turn) {
  const suffix = crypto.randomUUID();
  const grant = parent
    ? parent.grant
    : (
        await bootstrapWorkspace(app.db, {
          accountExternalSource: "test",
          accountExternalId: `account-${suffix}`,
          accountName: "Child completions",
          workspaceExternalSource: "test",
          workspaceExternalId: `workspace-${suffix}`,
          workspaceName: "Child completions",
          subjectId: `subject-${suffix}`,
        })
      ).workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(app.db, {
    accountId: grant.accountId,
    workspaceId,
    ...(parent
      ? {
          parentSessionId: parent.sessionId,
          createdByActor: {
            type: "agent_attempt" as const,
            attemptId: parent.attemptId,
            sessionId: parent.sessionId,
            turnId: parent.turnId,
            executionGeneration: parent.executionGeneration,
          },
        }
      : {}),
    resources: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    initialMessage: "Do the work and report it",
  });
  return { grant, workspaceId, session };
}

async function runningTurn(parent?: { turn: Awaited<ReturnType<typeof runningTurn>> }): Promise<{
  grant: Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];
  accountId: string;
  workspaceId: string;
  sessionId: string;
  turnId: string;
  triggerEventId: string;
  executionGeneration: number;
  attemptId: string;
}> {
  const { grant, workspaceId, session } = await openChat(parent?.turn);
  await initializeSessionStartAtomically(app.db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(app.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claim.action !== "claimed") throw new Error(`turn was not claimed: ${claim.action}`);
  return {
    grant,
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    turnId: claim.turn.id,
    triggerEventId: claim.turn.triggerEventId,
    executionGeneration: claim.turn.executionGeneration,
    attemptId,
  };
}

async function finishedChild(parent: Turn): Promise<Turn> {
  const child = await runningTurn({ turn: parent });
  const settled = await applySessionTurnSettlement(app.db, child.workspaceId, {
    sessionId: child.sessionId,
    turnId: child.turnId,
    triggerEventId: child.triggerEventId,
    attemptId: child.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.completed", payload: { output: `Answer of ${child.sessionId}` } }],
  });
  if (settled.action !== "settled") throw new Error(`turn did not settle: ${settled.action}`);
  return child;
}

async function finishedChildren(parent: Turn, count = CHILDREN): Promise<Turn[]> {
  const children: Turn[] = [];
  for (let first = 0; first < count; first += 10) {
    children.push(
      ...(await Promise.all(
        Array.from({ length: Math.min(10, count - first) }, () => finishedChild(parent)),
      )),
    );
  }
  return children;
}

async function parentWrites(parent: Turn): Promise<void> {
  await appendSessionEventsForTurnAttempt(
    app.db,
    parent.workspaceId,
    parent.sessionId,
    parent.turnId,
    parent.executionGeneration,
    parent.attemptId,
    [{ type: "agent.message.completed", payload: { text: "Working" } }],
  );
}

function notifyServices(): NotifyServices {
  return {
    db: workers.db,
    bus: { publish: async () => undefined } as unknown as EventBus,
    settings: testSettings(),
    observability: {
      info: () => undefined,
      error: (_message: string, detail: unknown) => {
        throw new Error(`notify failed: ${JSON.stringify(detail)}`);
      },
    } as unknown as NotifyServices["observability"],
    wakeSessionWorkflow: null,
  };
}

/** What a worker does when a child's turn ends, then what its workflow does. */
async function finish(child: Turn): Promise<void> {
  const episodeKey = await reportChildResultAtTurnEnd(notifyServices(), child);
  if (episodeKey) {
    await keepChildResultReportedOnce({ db: workers.db }, { ...child, episodeKey });
  }
  const settled = await settleSessionIdleWithParentOutbox(
    workers.db,
    child.workspaceId,
    child.sessionId,
  );
  if (settled.action === "settled" && settled.notifyParent) {
    await notifyParentOfChildIdle(
      notifyServices(),
      child.workspaceId,
      child.sessionId,
      settled.episodeKey,
    );
  }
}

async function codemodeCatalog(turn: Turn): Promise<string> {
  const { catalog } = createAttemptToolEnvironment({
    scope: {
      accountId: turn.accountId,
      workspaceId: turn.workspaceId,
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      attemptId: turn.attemptId,
      executionGeneration: turn.executionGeneration,
    },
    generation: 1,
    createdAt: new Date("2027-01-02T00:00:00.000Z"),
    definitions: [
      {
        identity: { serverId: "docs", toolName: "search" },
        modelName: "docs__search",
        description: "Run search",
        inputSchema: { type: "object", additionalProperties: true },
        source: "docs",
        approval: "none",
        execute: async () => ({ content: [] }),
      },
    ],
  });
  await persistAttemptToolCatalog(app.db, catalog);
  return catalog.digest;
}

const percentile = (values: number[], share: number) =>
  [...values].sort((a, b) => a - b)[
    Math.min(values.length - 1, Math.floor(values.length * share))
  ] ?? 0;

test("children finishing together are reported once each, in order, while the parent works", async () => {
  // A worker's pool is warm. Without this, the benchmark would mostly measure
  // new connections planning their first statements.
  if (BENCHMARK) await Promise.all((await finishedChildren(await runningTurn())).map(finish));
  const parent = await runningTurn();
  const catalogDigest = await codemodeCatalog(parent);
  const { grant: _grant, triggerEventId: _trigger, ...scope } = parent;
  const children = await finishedChildren(parent);

  const took: Record<string, number[]> = { append: [], submit: [], open: [], read: [] };
  const timed = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
    const start = performance.now();
    const answer = await run();
    took[name]!.push(performance.now() - start);
    return answer;
  };
  const pause = () => new Promise((resolve) => setTimeout(resolve, 5));
  const run = { finishing: true };
  // Time spent waiting for a lock, sampled from the server: per statement start.
  const waits = new Map<string, number>();
  const holders = new Map<string, number>();
  const sampling = (async () => {
    if (!BENCHMARK) return;
    while (run.finishing) {
      const at = performance.now();
      const rows = await fixture.admin<{ query: string; waits: boolean }[]>`
        with activity as materialized (
          select pid, state, wait_event_type, regexp_replace(query, '[[:space:]]+', ' ', 'g') as query
          from pg_stat_activity where datname = current_database()
        ), waiting as materialized (
          select query, pg_blocking_pids(pid) as blockers
          from activity where wait_event_type = 'Lock'
        )
        select query, true as waits from waiting
        union all
        -- A blocker that waits itself only stands earlier in the queue.
        select state || ': ' || query, false from activity
        where wait_event_type is distinct from 'Lock'
          and pid in (select unnest(blockers) from waiting)`;
      await new Promise((resolve) => setTimeout(resolve, 20));
      const span = performance.now() - at;
      const shorten = (text: string) =>
        text.replace(/select .{200,}? from /, "select ... from ").slice(0, 150);
      for (const row of rows) {
        const query = shorten(row.query);
        const counted = row.waits ? waits : holders;
        counted.set(query, (counted.get(query) ?? 0) + span);
      }
    }
  })();
  const appending = (async () => {
    while (run.finishing) {
      await timed("append", () => parentWrites(parent));
      await pause();
    }
  })();
  const calling = (async () => {
    while (run.finishing) {
      // Stay inside the turn's budget of unsettled calls.
      if (took.submit!.length >= 90) break;
      const call = {
        operationId: crypto.randomUUID(),
        catalogDigest,
        identity: { serverId: "docs", toolName: "search" },
        arguments: { query: "hello" },
        caller: { kind: "codemode" as const, subjectId: "agent:test" },
      };
      await timed("submit", () => submitCodemodeOperation(app.db, { ...scope, call }));
      await pause();
    }
  })();
  const opening = (async () => {
    while (run.finishing) {
      await timed("open", () => openChat(parent));
      await pause();
    }
  })();

  const reading = (async () => {
    for (const child of children) {
      if (!run.finishing) break;
      await timed("read", async () => {
        const events = await listSessionEvents(app.db, child.workspaceId, child.sessionId);
        const answer = events.find((event) => event.type === "turn.completed")!;
        const { recorded } = await recordConsumedChildAnswers(app.db, {
          ...scope,
          children: [{ sessionId: child.sessionId, sequences: [answer.sequence] }],
        });
        expect(recorded).toBe(1);
      });
      await pause();
    }
  })();

  const start = performance.now();
  const each = await Promise.all(
    children.map(async (child) => {
      const began = performance.now();
      await finish(child);
      return performance.now() - began;
    }),
  );
  const all = performance.now() - start;
  run.finishing = false;
  await Promise.all([sampling, appending, calling, opening, reading]);

  if (BENCHMARK) {
    const ms = (value: number) => Math.round(value);
    console.log(
      `${CHILDREN} children done in ${ms(all)} ms; one child p50 ${ms(percentile(each, 0.5))} max ${ms(Math.max(...each))}`,
    );
    for (const [name, values] of Object.entries(took)) {
      if (values.length === 0) continue;
      console.log(
        `parent ${name}: ${values.length} calls, p50 ${ms(percentile(values, 0.5))} p95 ${ms(percentile(values, 0.95))} max ${ms(Math.max(...values))} ms`,
      );
    }
    for (const [title, map] of [
      ["waiting", waits],
      ["holding", holders],
    ] as const) {
      const total = [...map.values()].reduce((sum, value) => sum + value, 0);
      console.log(`${title}: ${ms(total)} ms in all`);
      for (const [query, span] of [...map].sort((a, b) => b[1] - a[1]).slice(0, 12))
        console.log(`  ${String(ms(span)).padStart(7)}  ${query}`);
    }
  }

  const updates = await fixture.admin<{ source_id: string; n: number }[]>`
    select source_id, count(*)::int as n from session_system_updates
    where session_id = ${parent.sessionId}::uuid and kind = 'child_terminal_result'
    group by source_id`;
  expect(updates).toHaveLength(CHILDREN);
  expect(updates.every((row) => row.n === 1)).toBe(true);
  const [left] = await fixture.admin<{ pending: number }[]>`
    select count(*)::int as pending from session_system_update_outbox
    where target_session_id = ${parent.sessionId}::uuid and status <> 'delivered'`;
  expect(left!.pending).toBe(0);
  // Every event of the parent has its own place, without gaps.
  const [events] = await fixture.admin<
    { n: number; first: number; last: number; cursor: number }[]
  >`
    select count(*)::int as n, min(sequence)::int as first, max(sequence)::int as last,
      (select last_sequence::int from session_event_cursors
        where session_id = ${parent.sessionId}::uuid) as cursor
    from session_events where session_id = ${parent.sessionId}::uuid`;
  expect(events!.last - events!.first + 1).toBe(events!.n);
  expect(events!.cursor).toBe(events!.last);
});

test("a child that settles keeps its parent from being deleted, not from working", async () => {
  const parent = await runningTurn();
  for (const child of await finishedChildren(parent, 4)) {
    // Random ids put the parent before some children in lock order, after others.
    await workers.db.transaction(async (tx) => {
      const settled = await settleSessionIdleWithParentOutbox(
        tx as unknown as Database,
        child.workspaceId,
        child.sessionId,
      );
      expect(settled).toMatchObject({ action: "settled", notifyParent: true });
      // Both finish while the child's settlement is still open.
      await parentWrites(parent);
      await openChat(parent);
      await expect(
        fixture.admin`select id from sessions where id = ${parent.sessionId}::uuid for update nowait`.execute(),
      ).rejects.toThrow("could not obtain lock");
    });
  }
}, 60_000);

test("of many deliveries to one parent, one stands in the queue for its row", async () => {
  const parent = await runningTurn();
  const children = await finishedChildren(parent, 5);
  const deliver = async (child: Turn) => {
    const settled = await settleSessionIdleWithParentOutbox(
      workers.db,
      child.workspaceId,
      child.sessionId,
    );
    if (settled.action !== "settled") throw new Error("child did not settle");
    const outbox = await getSessionSystemUpdateOutboxByDedupeKey(workers.db, {
      accountId: child.accountId,
      workspaceId: child.workspaceId,
      dedupeKey: `child-completion:${child.sessionId}:${settled.episodeKey}`,
    });
    if (!outbox) throw new Error("missing pending delivery");
    return () =>
      addSessionSystemUpdateWithSourceMutation(
        workers.db,
        {
          ...outbox,
          ...sessionSystemUpdateOutboxKindPayload(outbox),
          sessionId: outbox.targetSessionId,
        },
        (tx) => markSessionSystemUpdateOutboxDeliveredInTransaction(tx, outbox),
        { queueWithOtherDeliveries: true },
      );
  };
  const deliveries = await Promise.all(children.map(deliver));
  let delivering: Promise<Array<{ added: boolean }>> | undefined;
  await fixture.admin.begin(async (holder) => {
    await holder`select id from sessions where id = ${parent.sessionId}::uuid for no key update`;
    delivering = Promise.all(deliveries.map((run) => run()));
    delivering.catch(() => undefined);
    let waiting: string[] = [];
    const deadline = performance.now() + 30_000;
    while (waiting.length < children.length && performance.now() < deadline) {
      await Bun.sleep(10);
      const rows = await fixture.admin<{ wait_event: string }[]>`
        select wait_event from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      waiting = rows.map((row) => row.wait_event);
    }
    expect(waiting).toHaveLength(children.length);
    expect(waiting.filter((event) => event !== "advisory")).toHaveLength(1);
  });
  expect((await delivering!).every((result) => result.added)).toBe(true);
}, 60_000);
