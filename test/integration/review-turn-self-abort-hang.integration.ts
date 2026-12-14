import { ORCHESTRATOR_TURN_ACTIVITY } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Database } from "@opengeni/db";
import {
  claimDueOrchestratorSessions,
  insertOrchestratorTurnDispatch,
} from "@opengeni/orchestrator/testing";
import {
  fixedTurnAdmission,
  PostgresTurnRunner,
  signalOrchestratorSession,
} from "@opengeni/orchestrator";
import {
  acquireOrchestratorTestDatabase,
  outageDatabase,
  type OrchestratorTestDatabase,
} from "./helpers/orchestrator";

// Review proof (PR #8574): a turn worker cut off from Postgres should stop its
// turn about two leases after its last confirmed renewal. With a partition
// that fails statements fast this holds; with one where statements hang (TCP
// packets dropped, no reset) the single-flight renewal never returns and the
// self-abort check inside it never runs.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Like outageDatabase, but statements hang while `hang` is set. */
function hangingDatabase(db: Database): { db: Database; hang: boolean } {
  const state = { hang: false, db: undefined as unknown as Database };
  state.db = new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if ((property === "execute" || property === "transaction") && typeof value === "function") {
        return (...args: unknown[]) => {
          if (state.hang) return new Promise(() => undefined);
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      }
      return typeof value === "function" ? (value as Function).bind(target) : value;
    },
  });
  return state;
}

async function queuedTurn(db: Database, taskQueue: string) {
  const target = {
    accountId: crypto.randomUUID(),
    workspaceId: crypto.randomUUID(),
    sessionId: crypto.randomUUID(),
    workflowId: `session-${crypto.randomUUID()}`,
    taskQueue,
  };
  await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
  const claims = await claimDueOrchestratorSessions(db, {
    taskQueue,
    owner: "c",
    leaseMs: 600_000,
    limit: 10,
  });
  const claim = claims.find((row) => row.sessionId === target.sessionId)!;
  const id = crypto.randomUUID();
  await insertOrchestratorTurnDispatch(db, {
    id,
    attemptId: crypto.randomUUID(),
    sessionId: target.sessionId,
    workflowRunId: claim.runId!,
    epoch: claim.epoch,
    owner: "c",
    leaseMs: 600_000,
    taskQueue: `${taskQueue}-turns`,
    input: { attemptId: crypto.randomUUID(), turn: { marker: id } },
  });
  return id;
}

describe("review: turn self-abort when renewals cannot reach Postgres", () => {
  let database: OrchestratorTestDatabase;
  beforeAll(async () => {
    database = await acquireOrchestratorTestDatabase("review-turn-self-abort");
  }, 120_000);
  afterAll(async () => {
    await database?.close();
  });

  for (const mode of ["failing", "hanging"] as const) {
    test(`${mode} statements: the turn is cancelled within a few leases`, async () => {
      const leaseMs = 2_000;
      const taskQueue = `review-${mode}-${crypto.randomUUID()}`;
      const failing = outageDatabase(database.db);
      const hanging = hangingDatabase(database.db);
      const runnerDb = mode === "failing" ? failing.db : hanging.db;
      let started = false;
      const events: string[] = [];
      const runner = new PostgresTurnRunner({
        turn: ORCHESTRATOR_TURN_ACTIVITY,
        db: runnerDb,
        taskQueue: `${taskQueue}-turns`,
        activities: {
          runAgentTurn: async () => {
            started = true;
            // A long turn; the runner's cancel is what we observe.
            await sleep(60_000);
            return { status: "idle" };
          },
        },
        admission: fixedTurnAdmission(2),
        pollMs: 100,
        renewEveryMs: 500,
        leaseMs,
        heartbeatTimeoutMs: 600_000,
        shutdownGraceMs: 100,
        shutdownForceMs: 100,
        hintPickupJitterMs: 0,
        observability: {
          incrementCounter: (input: { labels?: Record<string, string> }) => {
            if (input.labels?.event) events.push(input.labels.event);
          },
        } as never,
      });
      runner.start();
      try {
        await queuedTurn(database.db, taskQueue);
        const until = Date.now() + 10_000;
        while (Date.now() < until) {
          if (started) break;
          await sleep(50);
        }
        expect(started).toBe(true);
        await sleep(1_000);
        if (mode === "failing") failing.outage = true;
        else hanging.hang = true;
        // Two leases after the last confirmed renewal, plus slack.
        await sleep(leaseMs * 4);
        console.log(`[review] ${mode}: events=${JSON.stringify(events)}`);
        expect(events).toContain("turn_lease_expired");
      } finally {
        failing.outage = false;
        hanging.hang = false;
        await runner.shutdown().catch(() => undefined);
      }
    }, 60_000);
  }
});
