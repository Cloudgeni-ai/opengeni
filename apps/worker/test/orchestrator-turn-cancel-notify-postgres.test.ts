import { ORCHESTRATOR_TURN_ACTIVITY } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Context } from "@temporalio/activity";
import postgres from "postgres";
import {
  claimDueOrchestratorSessions,
  insertOrchestratorTurnDispatch,
  ORCHESTRATOR_CANCEL_CHANNEL,
  readOrchestratorTurnDispatch,
  requestOrchestratorTurnCancel,
} from "@opengeni/orchestrator/testing";
import {
  createOrchestratorNotificationSource,
  signalOrchestratorSession,
  type OrchestratorNotificationSource,
} from "@opengeni/orchestrator";
import { createDb, type DbClient } from "@opengeni/db";
import { orchestratorDbosSchema } from "@opengeni/orchestrator/testing";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { fixedTurnAdmission, PostgresTurnRunner } from "@opengeni/orchestrator";

// The turn runner's cancel channel on real PostgreSQL with the production
// posture. LISTEN/NOTIFY needs no privilege beyond CONNECT, so a role that can
// connect to the database but holds no grant on any Opengeni table can send
// on the orchestrator channels (and read the dispatch ids the dispatch channel
// broadcasts). A NOTIFY is only a hint: a running turn stops only when its
// dispatch row says cancellation was requested.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let notifications: OrchestratorNotificationSource | null = null;
let intruder: postgres.Sql | null = null;
const intruderRole = `og_rs_intruder_${randomUUID().slice(0, 8)}`;
const CONTROL_QUEUE = "rs-control";
const TURN_QUEUE = "rs-control-turns";

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-turn-cancel", "og_tcancel");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl, { max: 6, searchPath: shared.schema });
  // A login with no grants at all; CONNECT is what any role that may reach
  // the database (a reporting or dashboard login, another install's runtime
  // role on a shared cluster) already has.
  await shared.admin.unsafe(`CREATE ROLE ${intruderRole} LOGIN PASSWORD 'intruder'`);
  const [database] = await shared.admin<{ name: string }[]>`select current_database() as name`;
  await shared.admin.unsafe(`GRANT CONNECT ON DATABASE "${database!.name}" TO ${intruderRole}`);
  const intruderUrl = new URL(shared.adminUrl);
  intruderUrl.username = intruderRole;
  intruderUrl.password = "intruder";
  intruder = postgres(intruderUrl.toString(), { max: 1 });
  notifications = createOrchestratorNotificationSource(shared.appUrl, {
    searchPath: shared.schema,
    reconnectDelayMs: 100,
  });
  const connected = new Promise<void>((resolve) => {
    const unsubscribe = notifications!.subscribe((event) => {
      if (event.type === "connected") {
        unsubscribe();
        resolve();
      }
    });
  });
  await connected;
}, 300_000);

afterAll(async () => {
  await intruder?.end({ timeout: 5 }).catch(() => undefined);
  await notifications?.close();
  await client?.close();
  await shared?.admin.unsafe(`DROP OWNED BY ${intruderRole}`).catch(() => undefined);
  await shared?.admin.unsafe(`DROP ROLE IF EXISTS ${intruderRole}`).catch(() => undefined);
  await shared?.release();
}, 120_000);

async function until(predicate: () => Promise<boolean> | boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("condition not reached in time");
}

/** A running turn whose activity waits until released or cancelled. */
async function runningTurn(
  options: {
    /** The runner's own pool (default: the suite's). */
    runnerDb?: DbClient["db"];
    leaseMs?: number;
    renewEveryMs?: number;
    renewRetryMs?: number;
  } = {},
) {
  const db = client!.db;
  const sessionId = randomUUID();
  const accountId = randomUUID();
  const workspaceId = randomUUID();
  const workflowId = `session-${sessionId}`;
  await signalOrchestratorSession(db, {
    sessionId,
    accountId,
    workspaceId,
    workflowId,
    taskQueue: CONTROL_QUEUE,
    kind: "queueChanged",
    start: true,
  });
  const coordinator = `rs-coordinator-${sessionId}`;
  const [claimed] = await claimDueOrchestratorSessions(db, {
    taskQueue: CONTROL_QUEUE,
    owner: coordinator,
    leaseMs: 60_000,
    limit: 1,
  });
  expect(claimed?.sessionId).toBe(sessionId);
  const dispatchId = randomUUID();
  const attemptId = randomUUID();
  const inserted = await insertOrchestratorTurnDispatch(db, {
    id: dispatchId,
    attemptId,
    sessionId,
    workflowRunId: claimed!.runId!,
    epoch: claimed!.epoch,
    owner: coordinator,
    leaseMs: 60_000,
    taskQueue: TURN_QUEUE,
    input: {
      attemptId,
      turn: {
        accountId,
        workspaceId,
        sessionId,
        workflowId,
        workflowRunId: claimed!.runId!,
        attemptId,
        trigger: { kind: "next" },
      },
    },
  });
  expect(inserted).toBe(true);
  let release!: () => void;
  const released = new Promise<{ status: "unclaimed"; reason: "no-work" }>((resolve) => {
    release = () => resolve({ status: "unclaimed", reason: "no-work" });
  });
  let started = false;
  const cancelled: { reason?: string; atMs?: number } = {};
  const runner = new PostgresTurnRunner({
    turn: ORCHESTRATOR_TURN_ACTIVITY,
    db: options.runnerDb ?? db,
    taskQueue: TURN_QUEUE,
    activities: {
      runAgentTurn: async () => {
        started = true;
        return await Promise.race([
          released,
          Context.current().cancelled.catch((error: unknown) => {
            cancelled.reason = error instanceof Error ? error.message : String(error);
            cancelled.atMs = Date.now();
            throw error;
          }),
        ]);
      },
    },
    admission: fixedTurnAdmission(1),
    notifications: notifications!,
    owner: `rs-turn-${sessionId}`,
    // Renewal far apart, so a prompt stop can only come from the NOTIFY path.
    leaseMs: options.leaseMs ?? 60_000,
    renewEveryMs: options.renewEveryMs ?? 20_000,
    ...(options.renewRetryMs !== undefined ? { renewRetryMs: options.renewRetryMs } : {}),
    pollMs: 100,
  });
  runner.start();
  await until(() => started);
  return { runner, dispatchId, release, cancelled };
}

describe("turn runner cancel channel", () => {
  test("a NOTIFY from a role without table grants does not cancel a running turn", async () => {
    if (!shared || !client) return;
    const { runner, dispatchId, release } = await runningTurn();
    try {
      // The intruder cannot read the dispatch table ...
      await expect(
        intruder!.unsafe(`select id from ${shared.schema}.orchestrator_turn_dispatches`),
      ).rejects.toThrow(/permission denied/);
      // ... but it can send on the cancel channel with the id the dispatch
      // channel broadcast.
      await intruder!`select pg_notify(${ORCHESTRATOR_CANCEL_CHANNEL}, ${JSON.stringify({
        schema: shared.schema,
        id: dispatchId,
      })})`;
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      const row = await readOrchestratorTurnDispatch(client.db, dispatchId);
      expect(row?.cancelRequested).toBe(false);
      expect(row?.state).toBe("running");
      expect(runner.runningTurns).toBe(1);
      release();
      await until(
        async () =>
          (await readOrchestratorTurnDispatch(client!.db, dispatchId))?.state === "completed",
      );
    } finally {
      release();
      await runner.shutdown();
    }
  }, 60_000);

  test("a cancellation the session loop requested still stops the turn at once", async () => {
    if (!shared || !client) return;
    const { runner, dispatchId, release } = await runningTurn();
    try {
      const requestedAt = Date.now();
      await requestOrchestratorTurnCancel(client.db, dispatchId);
      await until(
        async () =>
          (await readOrchestratorTurnDispatch(client!.db, dispatchId))?.state === "cancelled",
        5_000,
      );
      // Well inside the 20 s renewal: the NOTIFY path delivered it.
      expect(Date.now() - requestedAt).toBeLessThan(5_000);
    } finally {
      release();
      await runner.shutdown();
    }
  }, 60_000);

  test("a turn whose lease renewals keep failing stops locally a lease after its lease ran out", async () => {
    if (!shared || !client) return;
    // The runner's own pool, closed under it: every renewal fails from then on.
    const runnerPool = createDb(shared.appUrl, { max: 2, searchPath: shared.schema });
    const leaseMs = 3_000;
    const { runner, dispatchId, release, cancelled } = await runningTurn({
      runnerDb: runnerPool.db,
      leaseMs,
      renewEveryMs: 1_000,
      renewRetryMs: 200,
    });
    try {
      const cutAt = Date.now();
      await runnerPool.close();
      await until(() => cancelled.reason !== undefined, 2 * leaseMs + 5_000);
      expect(cancelled.reason).toBe("TIMED_OUT");
      // A failover shorter than about two leases keeps the turn: it stops a
      // lease after the one its last renewal gave it, not before.
      expect(cancelled.atMs! - cutAt).toBeGreaterThan(leaseMs);
      expect(cancelled.atMs! - cutAt).toBeLessThan(2 * leaseMs + 2_000);
      await until(() => runner.runningTurns === 0);
      // The dispatch row still shows the turn running: the sweeper reports it
      // lost once the database lease expires, and the session recovers it.
      expect((await readOrchestratorTurnDispatch(client.db, dispatchId))?.state).toBe("running");
    } finally {
      release();
      await runner.shutdown().catch(() => undefined);
    }
  }, 60_000);

  test("a role without grants can read no orchestrator row or job payload", async () => {
    if (!shared || !client) return;
    const jobs = orchestratorDbosSchema(shared.schema);
    for (const relation of [
      `${shared.schema}.orchestrator_sessions`,
      `${shared.schema}.orchestrator_turn_dispatches`,
      `${shared.schema}.orchestrator_cutover_marker`,
      `${shared.schema}.scheduled_task_orchestration`,
      `${jobs}.workflow_status`,
      `${jobs}.workflow_input`,
      `${jobs}.operation_outputs`,
      `${jobs}.workflow_schedules`,
    ]) {
      await expect(intruder!.unsafe(`select 1 from ${relation} limit 1`)).rejects.toThrow(
        /permission denied/,
      );
    }
    await expect(
      intruder!.unsafe(`select ${jobs}.enqueue_workflow('opengeniJob', 'opengeni-control')`),
    ).rejects.toThrow(/permission denied/);
  }, 60_000);
});
