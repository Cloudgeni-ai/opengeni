import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { sql } from "drizzle-orm";
import {
  appendSessionEventsForTurnAttempt,
  bootstrapWorkspace,
  claimCodemodeOperation,
  claimSessionWorkForAttempt,
  CodemodeOperationLimitError,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  persistAttemptToolCatalog,
  submitCodemodeOperation,
} from "../src";

// Codemode submit, claim and execution start write only journal rows, yet they
// used to take the session event-write prefix (sessions FOR NO KEY UPDATE plus
// the event cursor, turn and attempt FOR UPDATE). A model that issues a dozen
// parallel calls then queued every admission of that session one behind the
// other on the session row, and each event append of the session waited behind
// the whole queue. They now take a read-only admission fence (FOR SHARE, no
// cursor): admissions run concurrently, and an append waits only for the
// admissions holding the row at that moment.
//
// New operations consume the per-turn active-operation budget. While it has
// room for every admission that can be under way, they share its lock; the last
// places are given out one at a time. The lock comes before the fence: a submit
// that waits for it holds no row lock, so a burst of parallel calls queued on
// the budget cannot hold off the session's event appends.

const HOLD_MS = 300;
const PARALLEL = 8;
const BUDGET_WAIT_LIMIT_MS = 3_000;

let available = true;
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb>;
let admin: ReturnType<typeof createDb>;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("codemode-admission-concurrency");
  if (!shared) {
    available = false;
    console.warn("[codemode-admission-concurrency] postgres unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
  admin = createDb(shared.adminUrl);
}, 180_000);

afterAll(async () => {
  await admin?.close().catch(() => undefined);
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

async function runningTurn() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `codemode-admission-account-${suffix}`,
    accountName: "Codemode admission",
    workspaceExternalSource: "test",
    workspaceExternalId: `codemode-admission-workspace-${suffix}`,
    workspaceName: "Codemode admission",
    subjectId: `codemode-admission-subject-${suffix}`,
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
  const started = await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  if (!started.turn) throw new Error("initial turn was not created");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId!, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
  const scope = {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
  const catalog = createAttemptToolEnvironment({
    scope,
    generation: 1,
    createdAt: new Date("2026-12-10T00:00:00.000Z"),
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
  }).catalog;
  await persistAttemptToolCatalog(client.db, catalog);
  return { scope, catalog };
}

function codemodeCall(catalogDigest: string) {
  return {
    operationId: crypto.randomUUID(),
    catalogDigest,
    identity: { serverId: "docs", toolName: "search" },
    arguments: { query: "hello" },
    caller: { kind: "codemode" as const, subjectId: "agent:test" },
  };
}

/**
 * Hold the turn's whole budget in another transaction, as the admission to one
 * of its last places does (and every admission of the release before the budget
 * was shared), until `release` is called.
 */
async function holdTurnBudget(scope: { workspaceId: string; turnId: string }) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let held!: () => void;
  const acquired = new Promise<void>((resolve) => {
    held = resolve;
  });
  const holder = admin.db.transaction(async (tx) => {
    await tx.execute(sql`
      select pg_advisory_xact_lock(
        hashtextextended(${`codemode-turn-budget:${scope.workspaceId}:${scope.turnId}`}, 0)
      )
    `);
    held();
    await released;
  });
  await acquired;
  return {
    release: async () => {
      release();
      await holder;
    },
  };
}

/** Wait until some backend is blocked on an advisory lock. */
async function untilAdvisoryWaiter(): Promise<void> {
  const deadline = performance.now() + BUDGET_WAIT_LIMIT_MS;
  while (performance.now() < deadline) {
    const rows = (await admin.db.execute(sql`
      select count(*)::int as waiting from pg_locks
      where locktype = 'advisory' and not granted
    `)) as unknown as Array<{ waiting: number }>;
    if ((rows[0]?.waiting ?? 0) > 0) return;
    await Bun.sleep(10);
  }
  throw new Error("the submit never queued on the turn budget");
}

function settlesWithin<T>(promise: Promise<T>, ms: number): Promise<"settled" | "pending"> {
  return Promise.race([
    promise.then(
      () => "settled" as const,
      () => "settled" as const,
    ),
    Bun.sleep(ms).then(() => "pending" as const),
  ]);
}

/**
 * Give every claim of this turn a fixed hold: the queued -> running update
 * sleeps inside the claim transaction, after its fence is taken.
 */
const slowClaimsFor = (turnId: string) =>
  slowRowsFor(
    turnId,
    "update",
    `old.state = 'queued' and new.state = 'running' and new.turn_id = '${turnId}'`,
  );
/** The same for every submit: its insert sleeps between the budget's count and the commit. */
const slowSubmitsFor = (turnId: string) =>
  slowRowsFor(turnId, "insert", `new.turn_id = '${turnId}'`);

async function slowRowsFor(
  turnId: string,
  write: "insert" | "update",
  when: string,
): Promise<() => Promise<void>> {
  const name = `codemode_slow_${write}_${turnId.replaceAll("-", "")}`;
  await admin.db.execute(
    sql.raw(`
      create function ${name}() returns trigger language plpgsql as $$
      begin
        perform pg_sleep(${HOLD_MS / 1000});
        return new;
      end $$;
      create trigger ${name} before ${write} on session_attempt_codemode_calls
        for each row
        when (${when})
        execute function ${name}();
    `),
  );
  return async () => {
    await admin.db.execute(
      sql.raw(`
        drop trigger if exists ${name} on session_attempt_codemode_calls;
        drop function if exists ${name}();
      `),
    );
  };
}

describe("Codemode admission fence", () => {
  test("parallel claims of one session hold the fence together, and an append waits about one hold", async () => {
    if (!available) return;
    const { scope, catalog } = await runningTurn();
    const calls = Array.from({ length: PARALLEL }, () => codemodeCall(catalog.digest));
    for (const call of calls) await submitCodemodeOperation(client.db, { ...scope, call });
    const dropSlowClaims = await slowClaimsFor(scope.turnId);
    try {
      const startedAt = performance.now();
      const claims = Promise.all(
        calls.map(async (call) => {
          const result = await claimCodemodeOperation(client.db, {
            ...scope,
            catalogDigest: catalog.digest,
            operationId: call.operationId,
            claimId: crypto.randomUUID(),
          });
          return {
            status: result.status,
            elapsed: performance.now() - startedAt,
          };
        }),
      );
      // Arrive while the claims are inside their hold.
      await Bun.sleep(HOLD_MS / 3);
      const appendStartedAt = performance.now();
      const append = appendSessionEventsForTurnAttempt(
        client.db,
        scope.workspaceId,
        scope.sessionId,
        scope.turnId,
        scope.executionGeneration,
        scope.attemptId,
        [
          {
            type: "agent.message.delta",
            turnId: scope.turnId,
            turnGeneration: scope.executionGeneration,
            turnAttemptId: scope.attemptId,
            payload: { delta: "while admissions are held" },
          },
        ],
      ).then(() => performance.now() - appendStartedAt);

      const [claimed, appendWait] = await Promise.all([claims, append]);
      expect(claimed.map((claim) => claim.status)).toEqual(calls.map(() => "claimed"));
      // Serialized on the session row these take PARALLEL holds (2.4 s); held
      // together they take about one.
      const slowest = Math.max(...claimed.map((claim) => claim.elapsed));
      expect(slowest).toBeLessThan(HOLD_MS * 3.5);
      // The append still waits for the admissions holding the turn when it
      // arrives (until the sessions-row write leaves the append path), but
      // only for them, not for a queue of every admission of the session.
      expect(appendWait).toBeLessThan(HOLD_MS * 3.5);
    } finally {
      await dropSlowClaims();
    }
  }, 60_000);

  test("the active-operation budget stays exact under parallel admission", async () => {
    if (!available) return;
    const { scope, catalog } = await runningTurn();
    for (let index = 0; index < 120; index += 1) {
      await submitCodemodeOperation(client.db, {
        ...scope,
        call: codemodeCall(catalog.digest),
      });
    }
    const results = await Promise.allSettled(
      Array.from({ length: 16 }, () =>
        submitCodemodeOperation(client.db, {
          ...scope,
          call: codemodeCall(catalog.digest),
        }),
      ),
    );
    const admitted = results.filter((result) => result.status === "fulfilled").length;
    const refused = results.filter(
      (result) =>
        result.status === "rejected" && result.reason instanceof CodemodeOperationLimitError,
    ).length;
    expect({ admitted, refused }).toEqual({ admitted: 8, refused: 8 });
    const [row] = (await admin.db.execute(sql`
      select count(*)::int as active from session_attempt_codemode_calls
      where turn_id = ${scope.turnId} and state in ('queued', 'running', 'waiting_for_approval')
    `)) as unknown as Array<{ active: number }>;
    expect(row?.active).toBe(128);
  }, 120_000);

  test("parallel submits are admitted side by side, not one behind the other", async () => {
    if (!available) return;
    const { scope, catalog } = await runningTurn();
    const parallel = createDb(shared!.appUrl, { max: 2 * PARALLEL });
    const dropSlowSubmits = await slowSubmitsFor(scope.turnId);
    try {
      const startedAt = performance.now();
      const submitted = await Promise.all(
        Array.from({ length: 2 * PARALLEL }, () =>
          submitCodemodeOperation(parallel.db, { ...scope, call: codemodeCall(catalog.digest) }),
        ),
      );
      expect(submitted.every((result) => result.created)).toBe(true);
      // One at a time these take 16 holds. Side by side they take one, and two
      // or three where operation ids share a lane.
      expect(performance.now() - startedAt).toBeLessThan(HOLD_MS * PARALLEL);
    } finally {
      await dropSlowSubmits();
      await parallel.close();
    }
  }, 60_000);

  // 90 places are taken: the first of these admissions share the budget and the
  // last ones go through it alone. Every admission is held between its count and
  // its commit, so a count that misses the ones beside it would admit too many.
  test("the budget stays exact when a burst crosses from shared to single admission", async () => {
    if (!available) return;
    const { scope, catalog } = await runningTurn();
    const submit = (db: typeof client.db) =>
      submitCodemodeOperation(db, { ...scope, call: codemodeCall(catalog.digest) });
    const burst = createDb(shared!.appUrl, { max: 60 });
    let dropSlowSubmits = async () => {};
    try {
      await Promise.all(Array.from({ length: 90 }, () => submit(burst.db)));
      dropSlowSubmits = await slowSubmitsFor(scope.turnId);
      const results = await Promise.allSettled(Array.from({ length: 60 }, () => submit(burst.db)));
      const refused = results.filter((result) => result.status === "rejected");
      expect(refused.map((result) => result.reason.name)).toEqual(
        Array.from({ length: 22 }, () => "CodemodeOperationLimitError"),
      );
      const [row] = (await admin.db.execute(sql`
        select count(*)::int as active from session_attempt_codemode_calls
        where turn_id = ${scope.turnId} and state in ('queued', 'running', 'waiting_for_approval')
      `)) as unknown as Array<{ active: number }>;
      expect(row?.active).toBe(128);
    } finally {
      await dropSlowSubmits();
      await burst.close();
    }
  }, 120_000);

  test("a submit queued on the turn's budget holds no row lock an event append needs", async () => {
    if (!available) return;
    const { scope, catalog } = await runningTurn();
    const budget = await holdTurnBudget(scope);
    let submit: Promise<unknown> = Promise.resolve();
    let append: Promise<unknown> = Promise.resolve();
    try {
      submit = submitCodemodeOperation(client.db, { ...scope, call: codemodeCall(catalog.digest) });
      await untilAdvisoryWaiter();
      append = appendSessionEventsForTurnAttempt(
        client.db,
        scope.workspaceId,
        scope.sessionId,
        scope.turnId,
        scope.executionGeneration,
        scope.attemptId,
        [
          {
            type: "agent.toolCall.output",
            turnId: scope.turnId,
            turnGeneration: scope.executionGeneration,
            turnAttemptId: scope.attemptId,
            payload: { id: crypto.randomUUID(), output: "while a submit waits for the budget" },
          },
        ],
      );
      // The submit is still queued; the append must not wait for it.
      expect(await settlesWithin(append, BUDGET_WAIT_LIMIT_MS)).toBe("settled");
      expect(await settlesWithin(submit, 0)).toBe("pending");
    } finally {
      await budget.release();
    }
    const appended = (await append) as { accepted: boolean; events: unknown[] };
    expect(appended.accepted).toBe(true);
    expect(appended.events).toHaveLength(1);
    const submitted = (await submit) as { created: boolean };
    expect(submitted.created).toBe(true);
  }, 60_000);

  test("a replay of an existing operation does not wait for the turn's budget", async () => {
    if (!available) return;
    const { scope, catalog } = await runningTurn();
    const call = codemodeCall(catalog.digest);
    const first = await submitCodemodeOperation(client.db, { ...scope, call });
    expect(first.created).toBe(true);
    const budget = await holdTurnBudget(scope);
    let replay: Promise<{ created: boolean; operation: { operationId: string } }> = Promise.resolve(
      { created: true, operation: { operationId: "" } },
    );
    try {
      replay = submitCodemodeOperation(client.db, { ...scope, call });
      expect(await settlesWithin(replay, BUDGET_WAIT_LIMIT_MS)).toBe("settled");
    } finally {
      await budget.release();
    }
    const replayed = await replay;
    expect(replayed.created).toBe(false);
    expect(replayed.operation.operationId).toBe(call.operationId);
  }, 60_000);
});
