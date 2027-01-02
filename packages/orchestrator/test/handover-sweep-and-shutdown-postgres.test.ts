import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import type { Client as TemporalClient } from "@temporalio/client";
import { WorkflowNotFoundError } from "@temporalio/client";
import { createDb, type DbClient } from "@opengeni/db";
import { PostgresSessionCoordinator } from "../src";
import {
  runOrchestratorMigrationSweep,
  type OrchestratorMigrationSweepCursor,
} from "../src/testing";

// The migration sweep's handovers and a control worker's shutdown on
// PostgreSQL with the production posture; Temporal is a stand-in.

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
const accountId = crypto.randomUUID();
const workspaceId = crypto.randomUUID();

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("orchestrator-handover-sweep", "og_hand");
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

async function addSession(taskQueue: string, backend: "temporal" | "postgres", ageMinutes = 0) {
  const sessionId = crypto.randomUUID();
  await shared!.admin.unsafe(
    `insert into ${shared!.schema}.orchestrator_sessions
       (session_id, account_id, workspace_id, workflow_id, task_queue, backend,
        handover_requested_at, next_wake_at)
     values ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6,
       case when $6 = 'temporal' then now() - $7 * interval '1 minute' end,
       case when $6 = 'postgres' then now() end)`,
    [sessionId, accountId, workspaceId, `session-${sessionId}`, taskQueue, backend, ageMinutes],
  );
  return sessionId;
}

async function sessionRow(sessionId: string) {
  const [row] = await shared!.admin.unsafe(
    `select backend, lease_owner, lease_expires_at > now() as leased
       from ${shared!.schema}.orchestrator_sessions where session_id = $1::uuid`,
    [sessionId],
  );
  return row as unknown as { backend: string; lease_owner: string | null; leased: boolean | null };
}

/** A Temporal whose listed runs are open; `failing` ones cannot be described. */
function temporalWith(open: ReadonlySet<string>, failing: ReadonlySet<string> = new Set()) {
  return {
    options: { namespace: "default" },
    workflowService: { listWorkflowExecutions: async () => ({ executions: [] }) },
    workflow: {
      getHandle: (workflowId: string) => ({
        describe: async () => {
          const sessionId = workflowId.replace("session-", "");
          if (failing.has(sessionId)) throw new Error("describe failed");
          if (open.has(sessionId)) return { status: { name: "RUNNING" } };
          throw new WorkflowNotFoundError("closed", workflowId, undefined);
        },
      }),
    },
  } as unknown as TemporalClient;
}

function sweeper(taskQueue: string, temporal: TemporalClient, failSignals = { count: 0 }) {
  const signalled: string[] = [];
  const cursor: OrchestratorMigrationSweepCursor = {};
  return {
    signalled,
    cursor,
    run: async () =>
      await runOrchestratorMigrationSweep({
        db: client!.db,
        primary: "postgres",
        temporal,
        port: {
          signalWithStart: async () => undefined,
          signal: async (target) => {
            if (failSignals.count > 0) {
              failSignals.count -= 1;
              throw new Error("signal lost");
            }
            signalled.push(target.sessionId);
            return "delivered";
          },
        },
        taskQueue,
        limit: 2,
        cursor,
      }),
  };
}

describe("migration sweep handovers", () => {
  test("runs that stay open do not keep closed ones from moving", async () => {
    if (!client) return;
    const queue = "handover-paging";
    const open = new Set<string>();
    for (let index = 0; index < 5; index += 1) {
      open.add(await addSession(queue, "temporal", 60 + index));
    }
    const closed = [await addSession(queue, "temporal", 2), await addSession(queue, "temporal", 1)];
    const sweep = sweeper(queue, temporalWith(open));
    expect((await sweep.run()).flipped).toBe(2);
    for (const sessionId of closed) expect((await sessionRow(sessionId)).backend).toBe("postgres");
    for (const sessionId of open) expect((await sessionRow(sessionId)).backend).toBe("temporal");
  }, 60_000);

  test("a lost handover signal is sent again, and one that arrived is not repeated each pass", async () => {
    if (!client) return;
    const queue = "handover-signal";
    const sessionId = await addSession(queue, "temporal", 10);
    const sweep = sweeper(queue, temporalWith(new Set([sessionId])), { count: 1 });
    expect((await sweep.run()).failures).toHaveLength(1);
    expect(sweep.signalled).toEqual([]);
    await sweep.run();
    await sweep.run();
    expect(sweep.signalled).toEqual([sessionId]);
    // Still open long after: signalled again.
    sweep.cursor.handoverSignals!.set(sessionId, performance.now() - 5 * 60_000);
    await sweep.run();
    expect(sweep.signalled).toEqual([sessionId, sessionId]);
  }, 60_000);

  test("one session that cannot be checked leaves the others moving", async () => {
    if (!client) return;
    const queue = "handover-failure";
    const failing = await addSession(queue, "temporal", 10);
    const closed = [];
    for (let index = 0; index < 4; index += 1) closed.push(await addSession(queue, "temporal"));
    const report = await sweeper(queue, temporalWith(new Set(), new Set([failing]))).run();
    expect(report.flipped).toBe(4);
    expect(report.failures).toHaveLength(1);
    for (const sessionId of closed) expect((await sessionRow(sessionId)).backend).toBe("postgres");
  }, 60_000);
});

describe("control worker shutdown", () => {
  test("keeps the lease of a loop that is still finishing its step", async () => {
    if (!client) return;
    const queue = "shutdown-lease";
    const sessionId = await addSession(queue, "postgres");
    let finish = () => {};
    const step = new Promise<void>((resolve) => (finish = resolve));
    let begin = () => {};
    const begun = new Promise<void>((resolve) => (begin = resolve));
    let runs = 0;
    const worker = () =>
      new PostgresSessionCoordinator({
        db: client!.db,
        workflow: async () => {
          runs += 1;
          begin();
          await step;
        },
        taskQueue: queue,
        activities: {},
        leaseMs: 1_500,
        renewEveryMs: 300,
        claimPollMs: 100,
        sweepEveryMs: 200,
      });
    const stopping = worker();
    const other = worker();
    stopping.start();
    try {
      await begun;
      other.start();
      const stopped = stopping.shutdown();
      // Well past the lease and the other worker's health gate.
      await Bun.sleep(5_000);
      expect(await sessionRow(sessionId)).toMatchObject({
        lease_owner: stopping.owner,
        leased: true,
      });
      expect(runs).toBe(1);
      finish();
      await stopped;
    } finally {
      finish();
      await stopping.shutdown();
      await other.shutdown();
    }
  }, 60_000);
});

describe("session peeks", () => {
  test("a burst of due sessions peeks a few at a time", async () => {
    if (!client) return;
    const queue = "peek-turns";
    const sessions = 20;
    for (let index = 0; index < sessions; index += 1) await addSession(queue, "postgres");
    let running = 0;
    let most = 0;
    const peeked = new Set<string>();
    const all = Promise.withResolvers<void>();
    const worker = new PostgresSessionCoordinator({
      db: client.db,
      workflow: async (host) => {
        await host.peek({ workspaceId, sessionId: host.input.sessionId } as never);
        peeked.add(host.input.sessionId);
        if (peeked.size === sessions) all.resolve();
        await host.close();
      },
      taskQueue: queue,
      activities: {
        peekSessionWork: async () => {
          running += 1;
          most = Math.max(most, running);
          await Bun.sleep(50);
          running -= 1;
          return { kind: "idle" };
        },
      },
      claimPollMs: 100,
      maxConcurrentPeeks: 3,
    });
    worker.start();
    try {
      await all.promise;
      expect(most).toBe(3);
    } finally {
      await worker.shutdown();
    }
  }, 60_000);
});
