import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type Database, type DbClient } from "@opengeni/db";
import { fixedTurnAdmission, PostgresSessionCoordinator, PostgresTurnRunner } from "../src";

// A database call whose reply never comes (packets dropped without a reset)
// on PostgreSQL: the worker goes on with its next call and shows it.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
const accountId = crypto.randomUUID();
const workspaceId = crypto.randomUUID();
const LEASE_MS = 1_500;

const CLAIM = "with unleased as";
const REATTACH_READ = "outcome_processed_at is null";
const RENEWAL = "lockable as";
const PICKUP = "with next as";

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-unanswered", "og_unans");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 120_000);

/**
 * The suite's database, except that statements containing `text` get no answer
 * until `answer()`: `times` of them, run only then.
 */
function silentDatabase(text: string, times: number) {
  const db = client!.db;
  let held = 0;
  let answer = () => {};
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const execute = async (statement: Parameters<typeof db.execute>[0]) => {
    if (held < times && JSON.stringify(statement).includes(text)) {
      held += 1;
      await answered;
    }
    return await db.execute(statement);
  };
  return {
    db: new Proxy(db, {
      get: (target, key) => (key === "execute" ? execute : Reflect.get(target, key, target)),
    }) as Database,
    held: () => held,
    answer: () => {
      times = 0;
      answer();
    },
  };
}

async function until(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await Bun.sleep(20);
  }
  throw new Error("condition not reached in time");
}

async function dueSession(taskQueue: string) {
  const sessionId = crypto.randomUUID();
  await shared!.admin.unsafe(
    `insert into ${shared!.schema}.orchestrator_sessions
       (session_id, account_id, workspace_id, workflow_id, task_queue, backend, next_wake_at)
     values ($1::uuid, $2::uuid, $3::uuid, $4, $5, 'postgres', now())`,
    [sessionId, accountId, workspaceId, `session-${sessionId}`, taskQueue],
  );
  return sessionId;
}

function controlWorker(taskQueue: string, db: Database) {
  let finish = () => {};
  const step = new Promise<void>((resolve) => (finish = resolve));
  const runs: string[] = [];
  const events: string[] = [];
  const worker = new PostgresSessionCoordinator({
    db,
    workflow: async (host) => {
      runs.push(host.input.sessionId);
      await step;
    },
    taskQueue,
    activities: {},
    leaseMs: LEASE_MS,
    renewEveryMs: 300,
    renewRetryMs: 100,
    claimPollMs: 100,
    sweepEveryMs: 200,
    observability: {
      incrementCounter: ({ labels, amount }) => {
        if (amount !== 0) events.push(String(labels?.event));
      },
    },
  });
  return { worker, runs, events, finish: () => finish() };
}

describe("a control worker whose database call is never answered", () => {
  for (const [name, text] of [
    ["claim", CLAIM],
    ["read before starting a session", REATTACH_READ],
  ] as const) {
    test(`claims again after a lost ${name}`, async () => {
      if (!client) return;
      const queue = `unanswered-${name}`;
      const sessionId = await dueSession(queue);
      const silent = silentDatabase(text, 1);
      const { worker, runs, finish } = controlWorker(queue, silent.db);
      worker.start();
      try {
        await until(() => silent.held() === 1);
        await until(() => runs.length > 0);
        expect(runs).toEqual([sessionId]);
        await until(() => worker.health().ok);
      } finally {
        finish();
        silent.answer();
        await worker.shutdown();
      }
    }, 60_000);
  }

  test("stays unready while claims go unanswered, and runs no late claim", async () => {
    if (!client) return;
    const queue = "unanswered-late";
    const silent = silentDatabase(CLAIM, Number.POSITIVE_INFINITY);
    const { worker, runs, events, finish } = controlWorker(queue, silent.db);
    worker.start();
    try {
      const sessionId = await dueSession(queue);
      await until(() => !worker.health().ok);
      // Through the following attempts, not only right after one failed.
      const seenUntil = Date.now() + 2.5 * LEASE_MS;
      while (Date.now() < seenUntil) {
        expect(worker.health()).toMatchObject({
          ok: false,
          lastError: expect.stringContaining("claim failed: no answer within"),
        });
        await Bun.sleep(20);
      }
      expect(events).toContain("claim_error");
      expect(runs).toEqual([]);
      silent.answer();
      await until(() => runs.length > 0);
      await until(() => worker.health().ok);
      expect(runs).toEqual([sessionId]);
      expect(worker.activeLoops).toBe(1);
    } finally {
      finish();
      silent.answer();
      await worker.shutdown();
    }
  }, 60_000);

  test("keeps its sessions when one lease renewal is lost", async () => {
    if (!client) return;
    const queue = "unanswered-renewal";
    const sessionId = await dueSession(queue);
    const silent = silentDatabase(RENEWAL, 1);
    const { worker, runs, events, finish } = controlWorker(queue, silent.db);
    worker.start();
    try {
      await until(() => silent.held() === 1);
      await Bun.sleep(2 * LEASE_MS);
      expect(events).toContain("renew_error");
      const [row] = await shared!.admin.unsafe(
        `select lease_owner, lease_expires_at > now() as leased, epoch::int as epoch
           from ${shared!.schema}.orchestrator_sessions where session_id = $1::uuid`,
        [sessionId],
      );
      expect(row).toMatchObject({ lease_owner: worker.owner, leased: true, epoch: 1 });
      expect(runs).toEqual([sessionId]);
    } finally {
      finish();
      silent.answer();
      await worker.shutdown();
    }
  }, 60_000);

  test("shuts down while a claim and a renewal are unanswered", async () => {
    if (!client) return;
    for (const text of [CLAIM, RENEWAL]) {
      const queue = `unanswered-shutdown-${text}`;
      await dueSession(queue);
      const silent = silentDatabase(text, Number.POSITIVE_INFINITY);
      const { worker, finish } = controlWorker(queue, silent.db);
      worker.start();
      await until(() => silent.held() > 0);
      finish();
      const stopped = await Promise.race([
        worker.shutdown().then(() => true),
        Bun.sleep(3 * LEASE_MS).then(() => false),
      ]);
      silent.answer();
      expect(stopped).toBe(true);
    }
  }, 60_000);
});

describe("a turn worker whose pickup is never answered", () => {
  async function queuedTurn(taskQueue: string) {
    const sessionId = await dueSession(`${taskQueue}-control`);
    const id = crypto.randomUUID();
    await shared!.admin.unsafe(
      `insert into ${shared!.schema}.orchestrator_turn_dispatches
         (id, account_id, workspace_id, session_id, workflow_id, workflow_run_id, attempt_id,
          task_queue, coordinator_epoch, input)
       values ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, 'pg:run', $6::uuid, $7,
         1, '{"turn":{}}'::jsonb)`,
      [
        id,
        accountId,
        workspaceId,
        sessionId,
        `session-${sessionId}`,
        crypto.randomUUID(),
        taskQueue,
      ],
    );
    return id;
  }

  test("shows it, keeps its free slot, and starts no turn a late answer brings", async () => {
    if (!client) return;
    const queue = "unanswered-pickup";
    const silent = silentDatabase(PICKUP, Number.POSITIVE_INFINITY);
    let runs = 0;
    const runner = new PostgresTurnRunner({
      db: silent.db,
      taskQueue: queue,
      activities: { run: async () => void (runs += 1) },
      turn: { activityType: "run", workflowType: "session" },
      admission: fixedTurnAdmission(1),
      leaseMs: LEASE_MS,
      renewEveryMs: 300,
      pollMs: 100,
    });
    runner.start();
    try {
      const id = await queuedTurn(queue);
      await until(() => !runner.health().ok);
      const seenUntil = Date.now() + 2.5 * LEASE_MS;
      while (Date.now() < seenUntil) {
        expect(runner.health().ok).toBe(false);
        await Bun.sleep(20);
      }
      // A second attempt means the only slot was free again.
      expect(silent.held()).toBeGreaterThan(1);
      expect(runs).toBe(0);
      silent.answer();
      const state = async () =>
        (
          await shared!.admin.unsafe(
            `select state from ${shared!.schema}.orchestrator_turn_dispatches where id = $1::uuid`,
            [id],
          )
        )[0]!.state;
      await until(async () => (await state()) === "completed");
      expect(runs).toBe(1);
      await until(() => runner.health().ok);
    } finally {
      silent.answer();
      await runner.shutdown();
    }
  }, 60_000);

  test("does not stay unready once admission has no slot to ask with", async () => {
    if (!client) return;
    const queue = "unanswered-no-slot";
    const silent = silentDatabase(PICKUP, 1);
    const slots = fixedTurnAdmission(1);
    let refused = false;
    const runner = new PostgresTurnRunner({
      db: silent.db,
      taskQueue: queue,
      activities: { run: async () => {} },
      turn: { activityType: "run", workflowType: "session" },
      admission: {
        tryReserveSlot: (context) => (refused ? null : slots.tryReserveSlot(context)),
        releaseSlot: (context) => slots.releaseSlot(context),
        markSlotUsed: (context) => slots.markSlotUsed(context),
      },
      leaseMs: LEASE_MS,
      renewEveryMs: 300,
      pollMs: 100,
    });
    runner.start();
    try {
      await until(() => silent.held() > 0);
      // Memory runs short while the pickup hangs: no later pickup can answer.
      refused = true;
      await until(() => !runner.health().ok);
      await until(() => runner.health().ok);
    } finally {
      silent.answer();
      await runner.shutdown();
    }
  }, 60_000);
});
