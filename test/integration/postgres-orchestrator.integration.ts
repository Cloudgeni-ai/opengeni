import { ORCHESTRATOR_TURN_ACTIVITY } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import {
  abandonOrchestratorSessionLease,
  claimDueOrchestratorSessions,
  completeOrchestratorTurnDispatch,
  flipOrchestratorSessionToTemporal,
  insertOrchestratorTurnDispatch,
  orchestratorSessionHasUnprocessedDispatch,
  orchestratorTemporalPeekFence,
  pickupOrchestratorTurnDispatch,
  pickupOrchestratorTurnDispatches,
  readOrchestratorSession,
  readOrchestratorTurnDispatch,
  releaseOrchestratorSession,
  renewOrchestratorSessionLeases,
  requestOrchestratorSessionHandover,
  requestOrchestratorTurnCancel,
  markOrchestratorTurnDispatchProcessed,
  orchestratorTemporalEngineQuiet,
  removeIdleOrchestratorSessions,
  sweepOrchestratorTurnDispatches,
  flushOrchestratorHints,
  orchestratorHintStats,
  sendOrchestratorHint,
} from "@opengeni/orchestrator/testing";
import {
  signalOrchestratorSession,
  orchestratorTemporalDrainCounts,
  recordOrchestratorCutoverMarker,
  recordOrchestratorTemporalEngineSeen,
} from "@opengeni/orchestrator";
import {
  appendSessionEvents,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createSession,
  failSessionWorkBeforeAttemptClaim,
  initializeSessionStartAtomically,
  peekSessionWork,
  steerAgentSessionInTransaction,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import { ApplicationFailure } from "@temporalio/activity";
import { waitFor } from "@opengeni/testing/process";
import { rawRows } from "../../packages/db/src/database";
import { currentActivityContext } from "../../apps/worker/src/activities/streaming";
import type { OrchestratorObservability } from "@opengeni/orchestrator";
import { fixedTurnAdmission, PostgresTurnRunner } from "@opengeni/orchestrator";
import {
  acquireOrchestratorTestDatabase,
  orchestratorResultsWithin,
  outageDatabase,
  postgresSessionClient,
  postgresSessionClosed,
  postgresTestWorker,
  type OrchestratorTestDatabase,
} from "./helpers/orchestrator";

// Regression tests for the Postgres-native session orchestrator
// (docs/postgres-orchestrator.md §2.1, §2.2) on a real PostgreSQL database.
// Activities are in-memory fakes; the coordinator, the turn runner and every
// lease, timer and wake go through the orchestrator tables.

const testTimeoutMs = 60_000;

type Scope = { accountId: string; workspaceId: string; sessionId: string };
const scope = (): Scope => ({
  accountId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
});

function recordingObservability() {
  const stages: Array<{ stage: string; seconds: number }> = [];
  const warnings: Array<{ message: string; fields?: Record<string, unknown> }> = [];
  const observability: OrchestratorObservability = {
    observeHistogram: ((sample: {
      name: string;
      value: number;
      labels?: Record<string, unknown>;
    }) => {
      if (sample.name === "opengeni_orchestrator_stage_seconds") {
        stages.push({ stage: String(sample.labels?.stage), seconds: sample.value });
      }
    }) as never,
    warn: ((message: string, fields?: Record<string, unknown>) => {
      warnings.push({ message, ...(fields ? { fields } : {}) });
    }) as never,
  };
  return { observability, stages, warnings };
}

/**
 * How long this machine keeps a 10 ms timer and one trivial query waiting,
 * sampled until `stop`, which returns the slowest sample in milliseconds. A
 * wake-up is a timer and queries too, so its lateness is judged against this
 * and not against a fixed time a busy runner exceeds. It does not see a slow
 * commit: `timedDatabase` does.
 */
function measureStalls(db: OrchestratorTestDatabase["db"]): { stop: () => Promise<number> } {
  const stopped = new AbortController();
  const sampling = (async () => {
    let slowest = 0;
    while (!stopped.signal.aborted) {
      const startedAt = performance.now();
      await Bun.sleep(10);
      await db.execute(sql`select 1`);
      slowest = Math.max(slowest, performance.now() - startedAt - 10);
    }
    return slowest;
  })();
  return {
    stop: async () => {
      stopped.abort();
      return await sampling;
    },
  };
}

/**
 * The database, and the slowest statement run through it so far. A claim ends
 * when its commit has reached the disk, which on a shared runner now and then
 * takes hundreds of milliseconds while reads stay fast. A process runs one
 * claim at a time, so a timer that falls due meanwhile waits that long, and
 * only that long. Measured on the worker's own statements: a commit that was
 * slow for someone else excuses nothing.
 */
function timedDatabase(db: OrchestratorTestDatabase["db"]) {
  let slowest = 0;
  return {
    db: new Proxy(db, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver);
        if (property !== "execute") return value;
        return async (query: never) => {
          const startedAt = performance.now();
          try {
            return await (value as (query: never) => Promise<unknown>).call(target, query);
          } finally {
            slowest = Math.max(slowest, performance.now() - startedAt);
          }
        };
      },
    }),
    slowestMs: () => slowest,
  };
}

/** A durable-queue stand-in: each queued item is one turn; idle once empty. */
function queueActivities(
  queue: string[],
  run: (item: string, input: { attemptId: string }) => Promise<void>,
) {
  let current: string | null = null;
  return {
    peekSessionWork: async () =>
      current || queue.length > 0 ? { kind: "runnable" } : { kind: "idle" },
    markSessionIdle: async () => undefined,
    failSessionAttempt: async () => undefined,
    settleSessionInterruptions: async () => ({ action: "continue" }),
    runAgentTurn: async (input: { attemptId: string }) => {
      current ??= queue.shift() ?? null;
      if (!current) return { status: "unclaimed", reason: "no-work" };
      const item = current;
      await run(item, input);
      current = null;
      return { status: "idle", turnId: item, attemptId: input.attemptId };
    },
  };
}

describe("Postgres orchestrator", () => {
  let database: OrchestratorTestDatabase;

  beforeAll(async () => {
    database = await acquireOrchestratorTestDatabase("orchestrator");
  }, 120_000);

  afterAll(async () => {
    await database?.close();
  }, 60_000);

  test(
    "runs queued turns, closes, and a later wake restarts the loop",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const queue = ["one"];
      const ran: string[] = [];
      const { observability, stages } = recordingObservability();
      const worker = postgresTestWorker(
        database,
        taskQueue,
        queueActivities(queue, async (item) => {
          ran.push(item);
        }),
        { observability },
      );
      const run = worker.run();
      try {
        const client = postgresSessionClient(database.db);
        const workflowId = `session-${crypto.randomUUID()}`;
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [scope()],
        });
        await handle.result();
        expect(ran).toEqual(["one"]);
        queue.push("two");
        await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [scope()],
          signal: "userMessage",
          signalArgs: ["event-2"],
        });
        await waitFor(() => ran.length === 2);
        await handle.result();
        expect(ran).toEqual(["one", "two"]);
        // Every stage of message → turn start is recorded on the Postgres path.
        const seen = new Set(stages.map((entry) => entry.stage));
        expect(seen.has("wake_to_loop")).toBe(true);
        expect(seen.has("loop_to_dispatch")).toBe(true);
        expect(seen.has("dispatch_to_start")).toBe(true);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "lease renewal skips a row another transaction holds instead of waiting on it",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const a = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      const b = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...a, kind: "queueChanged", start: true });
      await signalOrchestratorSession(db, { ...b, kind: "queueChanged", start: true });
      const claimed = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "renewer",
        leaseMs: 30_000,
        limit: 10,
      });
      expect(claimed).toHaveLength(2);
      const sessions = claimed.map((row) => ({ sessionId: row.sessionId, epoch: row.epoch }));
      const expiryOf = async (sessionId: string) => {
        const [row] = await rawRows<{ ms: number }>(
          db,
          sql`select (extract(epoch from lease_expires_at) * 1000)::float8 as ms
            from orchestrator_sessions where session_id = ${sessionId}::uuid`,
        );
        return Number(row!.ms);
      };
      const before = await expiryOf(a.sessionId);
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      let locked!: () => void;
      const isLocked = new Promise<void>((resolve) => {
        locked = resolve;
      });
      // Another transaction holds session a's row (as a signal writer would).
      const holder = db.transaction(async (tx) => {
        await rawRows(
          tx as never,
          sql`select session_id from orchestrator_sessions
            where session_id = ${a.sessionId}::uuid for update`,
        );
        locked();
        await released;
      });
      await isLocked;
      try {
        const startedAt = Date.now();
        const result = await renewOrchestratorSessionLeases(db, {
          owner: "renewer",
          leaseMs: 60_000,
          sessions,
        });
        // It did not wait for the holder.
        expect(Date.now() - startedAt).toBeLessThan(2_000);
        expect(result.renewed.map((row) => row.sessionId)).toEqual([b.sessionId]);
        expect(result.busy).toEqual([a.sessionId]);
      } finally {
        release();
        await holder;
      }
      // The busy row kept its old lease; once free it renews.
      expect(await expiryOf(a.sessionId)).toBe(before);
      const again = await renewOrchestratorSessionLeases(db, {
        owner: "renewer",
        leaseMs: 60_000,
        sessions,
      });
      expect(again.renewed.map((row) => row.sessionId).sort()).toEqual(
        [a.sessionId, b.sessionId].sort(),
      );
      expect(again.busy).toEqual([]);
      expect(await expiryOf(a.sessionId)).toBeGreaterThan(before);
      // A row this owner no longer holds is neither renewed nor busy (lost).
      const lost = await renewOrchestratorSessionLeases(db, {
        owner: "someone-else",
        leaseMs: 60_000,
        sessions,
      });
      expect(lost).toEqual({ renewed: [], busy: [] });
    },
    testTimeoutMs,
  );

  test(
    "lease exclusivity and epoch fencing: a stale owner can neither renew, dispatch nor release",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const target = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      const [first] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "a",
        leaseMs: 30_000,
        limit: 10,
      });
      expect(first?.sessionId).toBe(target.sessionId);
      // A live lease is never claimed twice.
      expect(
        await claimDueOrchestratorSessions(db, {
          taskQueue,
          owner: "b",
          leaseMs: 30_000,
          limit: 10,
        }),
      ).toEqual([]);
      // The lease expires (its owner stopped renewing); the next claim takes over with a new epoch.
      await rawRows(
        db,
        sql`update orchestrator_sessions set lease_expires_at = now() - interval '1 second'
        where session_id = ${target.sessionId}::uuid returning session_id`,
      );
      // The due path never takes an expired lease; only the takeover scan does.
      expect(
        await claimDueOrchestratorSessions(db, {
          taskQueue,
          owner: "b",
          leaseMs: 30_000,
          limit: 10,
        }),
      ).toEqual([]);
      const [second] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "b",
        leaseMs: 30_000,
        limit: 10,
        takeoverExpired: true,
      });
      expect(second?.epoch).toBe(first!.epoch + 1);
      expect(second?.runId).not.toBe(first!.runId);
      // The stale owner is fenced everywhere.
      expect(
        (
          await renewOrchestratorSessionLeases(db, {
            owner: "a",
            leaseMs: 30_000,
            sessions: [{ sessionId: target.sessionId, epoch: first!.epoch }],
          })
        ).renewed,
      ).toEqual([]);
      expect(
        await insertOrchestratorTurnDispatch(db, {
          id: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          sessionId: target.sessionId,
          workflowRunId: first!.runId!,
          epoch: first!.epoch,
          owner: "a",
          leaseMs: 30_000,
          taskQueue: `${taskQueue}-turns`,
          input: {},
        }),
      ).toBe(false);
      expect(
        await releaseOrchestratorSession(db, {
          sessionId: target.sessionId,
          epoch: first!.epoch,
          owner: "a",
          counters: first!.counters,
          nextWakeAtMs: null,
        }),
      ).toBe(false);
      // The current owner holds it; a release whose counters are stale (a
      // signal landed) fails, so the wake keeps the loop running.
      await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: false });
      expect(
        await releaseOrchestratorSession(db, {
          sessionId: target.sessionId,
          epoch: second!.epoch,
          owner: "b",
          counters: second!.counters,
          nextWakeAtMs: null,
        }),
      ).toBe(false);
      const fresh = await readOrchestratorSession(db, target.sessionId);
      expect(
        await releaseOrchestratorSession(db, {
          sessionId: target.sessionId,
          epoch: second!.epoch,
          owner: "b",
          counters: fresh!.counters,
          nextWakeAtMs: null,
        }),
      ).toBe(true);
      expect(await postgresSessionClosed(db, target.workflowId)).toBe(true);
    },
    testTimeoutMs,
  );

  test(
    "two coordinators never run one session at once, and a crashed coordinator's session is taken over",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const sessions = Array.from({ length: 20 }, () => ({
        ...scope(),
        workflowId: `session-${crypto.randomUUID()}`,
      }));
      const queues = new Map(sessions.map((s) => [s.sessionId, ["a", "b", "c"]]));
      const active = new Map<string, number>();
      let overlap = 0;
      const done = new Map<string, number>();
      const activitiesFor = () => ({
        peekSessionWork: async (input: { sessionId: string }) =>
          (queues.get(input.sessionId)?.length ?? 0) > 0 ? { kind: "runnable" } : { kind: "idle" },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" }),
        runAgentTurn: async (input: { sessionId: string; attemptId: string }) => {
          const count = (active.get(input.sessionId) ?? 0) + 1;
          active.set(input.sessionId, count);
          if (count > 1) overlap += 1;
          try {
            await new Promise((resolve) => setTimeout(resolve, 20));
            const item = queues.get(input.sessionId)?.shift();
            if (!item) return { status: "unclaimed", reason: "no-work" };
            done.set(input.sessionId, (done.get(input.sessionId) ?? 0) + 1);
            return { status: "idle", turnId: item, attemptId: input.attemptId };
          } finally {
            active.set(input.sessionId, (active.get(input.sessionId) ?? 1) - 1);
          }
        },
      });
      // Coordinator a runs on its own pool: closing that pool is a crash
      // (no release, no renewal), and its leases run out.
      const aPool = database.pool();
      const a = postgresTestWorker(database, taskQueue, activitiesFor(), {
        owner: "a",
        roles: ["control"],
        maxConcurrentLoops: 5,
        db: aPool.db,
        leaseMs: 3_000,
        withoutNotifications: true,
      });
      const b = postgresTestWorker(database, taskQueue, activitiesFor(), { owner: "b" });
      // a claims first and queues turns no worker runs yet; b (control and
      // turn) starts only then, so a's sessions and dispatches are in flight
      // when a crashes.
      const runs = [a.run()];
      try {
        const client = postgresSessionClient(database.db);
        const handles = await Promise.all(
          sessions.map((s) =>
            client.workflow.start("sessionWorkflow", {
              taskQueue,
              workflowId: s.workflowId,
              args: [s],
            }),
          ),
        );
        await waitFor(() => (a.coordinator?.activeLoops ?? 0) === 5);
        runs.push(b.run());
        await waitFor(() => done.size > 0);
        await aPool.close();
        await orchestratorResultsWithin(database.db, handles, 40_000);
        expect(overlap).toBe(0);
        for (const s of sessions) expect(done.get(s.sessionId)).toBe(3);
      } finally {
        a.shutdown();
        b.shutdown();
        await Promise.all(runs);
      }
    },
    testTimeoutMs,
  );

  test(
    "a lost NOTIFY delays but never loses a wake",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const queue: string[] = [];
      const ran: string[] = [];
      // No LISTEN at all: every wake must arrive through the polls.
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          ...queueActivities(queue, async (item) => {
            ran.push(item);
          }),
          // Hold the loop open in a short post-turn wait so the wake lands on a live loop.
        },
        { withoutNotifications: true },
      );
      const run = worker.run();
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        queue.push("first");
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        await handle.result();
        queue.push("second");
        await client.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
          signal: "queueChanged",
        });
        await waitFor(() => ran.length === 2, { timeoutMs: 20_000 });
        expect(ran).toEqual(["first", "second"]);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "many sessions waking at once are each run exactly once under a per-process loop cap",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const sessions = Array.from({ length: 150 }, () => ({
        ...scope(),
        workflowId: `session-${crypto.randomUUID()}`,
      }));
      const remaining = new Set(sessions.map((s) => s.sessionId));
      const turns = new Map<string, number>();
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async (input: { sessionId: string }) =>
            remaining.has(input.sessionId) ? { kind: "runnable" } : { kind: "idle" },
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          settleSessionInterruptions: async () => ({ action: "continue" }),
          runAgentTurn: async (input: { sessionId: string; attemptId: string }) => {
            if (!remaining.delete(input.sessionId))
              return { status: "unclaimed", reason: "no-work" };
            turns.set(input.sessionId, (turns.get(input.sessionId) ?? 0) + 1);
            return { status: "idle", turnId: input.sessionId, attemptId: input.attemptId };
          },
        },
        { maxConcurrentLoops: 25 },
      );
      const run = worker.run();
      try {
        const client = postgresSessionClient(database.db);
        const handles = await Promise.all(
          sessions.map((s) =>
            client.workflow.signalWithStart("sessionWorkflow", {
              taskQueue,
              workflowId: s.workflowId,
              args: [s],
              signal: "userMessage",
              signalArgs: ["event"],
            }),
          ),
        );
        let peakLoops = 0;
        const sampler = setInterval(() => {
          peakLoops = Math.max(peakLoops, worker.coordinator!.activeLoops);
        }, 5);
        try {
          await Promise.all(handles.map((handle) => handle.result()));
        } finally {
          clearInterval(sampler);
        }
        expect(remaining.size).toBe(0);
        expect([...turns.values()].every((count) => count === 1)).toBe(true);
        expect(turns.size).toBe(sessions.length);
        expect(peakLoops).toBeLessThanOrEqual(25);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "a long human-input wait parks the lease on a durable timer and expires the request on time",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const expiresAt = new Date(Date.now() + 4_000).toISOString();
      let expired = false;
      const expiries: number[] = [];
      const { observability, stages } = recordingObservability();
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async () =>
            expired
              ? { kind: "idle" }
              : { kind: "approval-wait", humanInputRequestId: "request-1", expiresAt },
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          expireSessionHumanInput: async () => {
            expired = true;
            expiries.push(Date.now());
            return { action: "expired" };
          },
          runAgentTurn: async () => ({ status: "unclaimed", reason: "no-work" }),
        },
        { parkAfterMs: 500, observability },
      );
      const run = worker.run();
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        // Parked: no lease, a durable timer at the deadline, no loop in memory.
        await waitFor(async () => {
          const row = await readOrchestratorSession(database.db, s.sessionId);
          return (
            row !== null && row.epoch > 0 && row.leaseOwner === null && row.nextWakeAtMs !== null
          );
        });
        const parked = await readOrchestratorSession(database.db, s.sessionId);
        expect(Math.abs(parked!.nextWakeAtMs! - Date.parse(expiresAt))).toBeLessThan(1_500);
        expect(worker.coordinator!.activeLoops).toBe(0);
        await handle.result();
        expect(expiries).toHaveLength(1);
        expect(expiries[0]!).toBeGreaterThanOrEqual(Date.parse(expiresAt) - 50);
        // Timer lateness is measured for the durable timer.
        expect(stages.some((entry) => entry.stage === "timer_lateness")).toBe(true);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "parked durable timers fire on time, not at the next claim poll",
    async () => {
      // Production claim poll (1 s, jittered): before the local wake timer a
      // parked deadline waited for the next poll (soak: 416/722 ms p50/p95).
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const startedAt = Date.now();
      const deadlines = new Map<string, number>();
      const expiries = new Map<string, number>();
      const { observability, stages } = recordingObservability();
      const timed = timedDatabase(database.db);
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async (input: { sessionId: string }) =>
            expiries.has(input.sessionId)
              ? { kind: "idle" }
              : {
                  kind: "approval-wait",
                  humanInputRequestId: "request-1",
                  expiresAt: new Date(deadlines.get(input.sessionId)!).toISOString(),
                },
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          expireSessionHumanInput: async (input: { sessionId: string }) => {
            if (!expiries.has(input.sessionId)) expiries.set(input.sessionId, Date.now());
            return { action: "expired" };
          },
          runAgentTurn: async () => ({ status: "unclaimed", reason: "no-work" }),
        },
        { parkAfterMs: 500, claimPollMs: 1_000, db: timed.db, observability },
      );
      const run = worker.run();
      const stalls = measureStalls(database.db);
      try {
        const client = postgresSessionClient(database.db);
        const handles = [];
        for (let i = 0; i < 12; i += 1) {
          const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
          deadlines.set(s.sessionId, startedAt + 3_000 + i * 230);
          handles.push(
            await client.workflow.start("sessionWorkflow", {
              taskQueue,
              workflowId: s.workflowId,
              args: [s],
            }),
          );
        }
        await Promise.all(handles.map((handle) => handle.result()));
        const slowest = Math.round(await stalls.stop());
        const statement = Math.round(timed.slowestMs());
        const late = [...deadlines].map(([sessionId, at]) => expiries.get(sessionId)! - at);
        const timers = stages
          .filter((entry) => entry.stage === "timer_lateness")
          .map((entry) => Math.round(entry.seconds * 1000))
          .sort((a, b) => a - b);
        const p95 = timers[Math.ceil(0.95 * timers.length) - 1]!;
        console.log(
          `timer_lateness ms p50 ${timers[Math.floor(timers.length / 2)]} p95 ${p95} max ${timers.at(-1)}; expiry after deadline ms max ${Math.max(...late)}; slowest stall ${slowest} ms, slowest statement ${statement} ms`,
        );
        expect(timers.length).toBeGreaterThanOrEqual(deadlines.size);
        // Left to the next claim poll a timer is up to 1.2 s late.
        expect(p95).toBeLessThan(200 + 3 * slowest + statement);
        expect(Math.min(...late)).toBeGreaterThanOrEqual(-50);
        // The claim before it, and then its own claim's commit.
        expect(Math.max(...late)).toBeLessThan(400 + 3 * slowest + 2 * statement);
      } finally {
        await stalls.stop();
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "a claim whose answer comes late does not push the next timer back",
    async () => {
      // The claim that takes the first timer's row also says when the next one
      // is due, counted from its own now(). Its commit can wait for the disk
      // long after that, and that wait must not be added to the next timer.
      const heldMs = 1_000;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const { promise: allStarted, resolve: setDeadlines } = Promise.withResolvers<void>();
      const deadlines = new Map<string, number>();
      const expiries = new Map<string, number>();
      const dialect = (
        database.db as unknown as { dialect: { sqlToQuery(query: unknown): { sql: string } } }
      ).dialect;
      const timed = timedDatabase(database.db);
      let held = 0;
      const slowCommits = new Proxy(timed.db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (property !== "execute") return value;
          return async (query: never) => {
            const rows = await (value as (query: never) => Promise<unknown>).call(target, query);
            // Only a timer that fell due: a chat's first claim, at its start,
            // comes before anything is parked and says nothing of a next one.
            const claimedDueTimer =
              dialect.sqlToQuery(query).sql.includes("next_due as (") &&
              (rows as Array<{ session_id: string | null }>).some(
                (row) =>
                  row.session_id !== null &&
                  (deadlines.get(row.session_id) ?? Number.POSITIVE_INFINITY) <= Date.now(),
              );
            if (claimedDueTimer && held === 0) {
              held += 1;
              await Bun.sleep(heldMs);
            }
            return rows;
          };
        },
      });
      const { observability, stages } = recordingObservability();
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async (input: { sessionId: string }) => {
            await allStarted;
            return expiries.has(input.sessionId)
              ? { kind: "idle" }
              : {
                  kind: "approval-wait",
                  humanInputRequestId: "request-1",
                  expiresAt: new Date(deadlines.get(input.sessionId)!).toISOString(),
                };
          },
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          expireSessionHumanInput: async (input: { sessionId: string }) => {
            if (!expiries.has(input.sessionId)) expiries.set(input.sessionId, Date.now());
            return { action: "expired" };
          },
        },
        // No poll comes to the rescue between the two timers.
        { parkAfterMs: 200, claimPollMs: 10_000, db: slowCommits, observability },
      );
      const run = worker.run();
      const stalls = measureStalls(database.db);
      try {
        const client = postgresSessionClient(database.db);
        const sessions = [0, 1].map(() => ({
          ...scope(),
          workflowId: `session-${crypto.randomUUID()}`,
        }));
        const handles = await Promise.all(
          sessions.map((s) =>
            client.workflow.start("sessionWorkflow", {
              taskQueue,
              workflowId: s.workflowId,
              args: [s],
            }),
          ),
        );
        const firstAt = Date.now() + 1_500;
        sessions.forEach((s, i) => deadlines.set(s.sessionId, firstAt + i * (heldMs + 300)));
        setDeadlines();
        await Promise.all(handles.map((handle) => handle.result()));
        const slowest = await stalls.stop();
        expect(held).toBe(1);
        const timers = stages.filter((entry) => entry.stage === "timer_lateness");
        expect(timers.length).toBe(2);
        // Counted from the late answer, the second one was heldMs late.
        expect(Math.max(...timers.map((entry) => entry.seconds * 1_000))).toBeLessThan(
          200 + 3 * slowest + timed.slowestMs(),
        );
      } finally {
        setDeadlines();
        await stalls.stop();
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "dense parked timers across three control processes cost about one claim per timer",
    async () => {
      // 300 durable timers 10 ms apart and three control processes. Before
      // coalescing, every process claimed at every due time and again when
      // each loop ended (four claims a timer); now a process's wake claims
      // are 50-75 ms apart and back off while another process takes the rows.
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      let firstAt = 0;
      // Every loop waits here until all sessions are started, so the deadlines
      // do not depend on how long 300 starts take.
      const { promise: allStarted, resolve: setDeadlines } = Promise.withResolvers<void>();
      const deadlines = new Map<string, number>();
      const expiries = new Map<string, number>();
      const claims: number[] = [];
      const dialect = (
        database.db as unknown as { dialect: { sqlToQuery(query: unknown): { sql: string } } }
      ).dialect;
      const counting = new Proxy(database.db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver);
          if (property !== "execute") return value;
          return (query: never) => {
            if (dialect.sqlToQuery(query).sql.includes("next_due as (")) claims.push(Date.now());
            return (value as (query: never) => unknown).call(target, query);
          };
        },
      });
      const { observability, stages } = recordingObservability();
      const activities = {
        peekSessionWork: async (input: { sessionId: string }) => {
          await allStarted;
          return expiries.has(input.sessionId)
            ? { kind: "idle" }
            : {
                kind: "approval-wait",
                humanInputRequestId: "request-1",
                expiresAt: new Date(deadlines.get(input.sessionId)!).toISOString(),
              };
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        expireSessionHumanInput: async (input: { sessionId: string }) => {
          if (!expiries.has(input.sessionId)) expiries.set(input.sessionId, Date.now());
          return { action: "expired" };
        },
      };
      const workers = [0, 1, 2].map(() =>
        postgresTestWorker(database, taskQueue, activities, {
          parkAfterMs: 500,
          claimPollMs: 1_000,
          db: counting,
          roles: ["control"],
          observability,
        }),
      );
      const runs = workers.map((worker) => worker.run());
      let stalls: ReturnType<typeof measureStalls> | undefined;
      try {
        const client = postgresSessionClient(database.db);
        const sessions = Array.from({ length: 300 }, () => ({
          ...scope(),
          workflowId: `session-${crypto.randomUUID()}`,
        }));
        const handles = await Promise.all(
          sessions.map((s) =>
            client.workflow.start("sessionWorkflow", {
              taskQueue,
              workflowId: s.workflowId,
              args: [s],
            }),
          ),
        );
        firstAt = Date.now() + 6_000;
        sessions.forEach((s, i) => deadlines.set(s.sessionId, firstAt + i * 10));
        setDeadlines();
        await waitFor(() => workers.every((worker) => worker.coordinator!.activeLoops === 0));
        expect(Date.now()).toBeLessThan(firstAt);
        stalls = measureStalls(database.db);
        await Promise.all(handles.map((handle) => handle.result()));
        const slowest = Math.round(await stalls.stop());
        const lastAt = firstAt + 299 * 10;
        const inWindow = claims.filter((at) => at >= firstAt - 20 && at <= lastAt + 300).length;
        const timers = stages
          .filter((entry) => entry.stage === "timer_lateness")
          .map((entry) => Math.round(entry.seconds * 1000))
          .sort((a, b) => a - b);
        const p50 = timers[Math.floor(timers.length / 2)]!;
        console.log(
          `dense timers: ${inWindow} claims for ${deadlines.size} timers (${(inWindow / deadlines.size).toFixed(2)} a timer); timer_lateness ms p50 ${p50} p95 ${timers[Math.ceil(0.95 * timers.length) - 1]} max ${timers.at(-1)}; slowest stall ${slowest} ms`,
        );
        expect(expiries.size).toBe(deadlines.size);
        expect(inWindow / deadlines.size).toBeLessThan(1);
        // The timers themselves must claim, and take what is due. The claim
        // polls alone make about 13 claims here and leave the median timer
        // 200 ms late; with wake claims there are over 100, and the median is
        // below 40 ms. The least accepted is what one process makes alone,
        // held up by this run's slowest stall before every claim. On a machine
        // that stalls longer than this, both limits also let the polls alone
        // through, so they would only fail at random.
        if (slowest < 80) {
          expect(inWindow).toBeGreaterThan((lastAt - firstAt) / (75 + slowest));
          expect(p50).toBeLessThan(120 + slowest);
        }
      } finally {
        await stalls?.stop();
        for (const worker of workers) worker.shutdown();
        await Promise.all(runs);
      }
    },
    testTimeoutMs,
  );

  test(
    "an approval wait with no deadline parks until the signal, then resumes",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      let approved: string | null = null;
      let resumed = false;
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async () =>
            resumed
              ? { kind: "idle" }
              : approved
                ? { kind: "approval-pending", triggerEventId: approved }
                : { kind: "approval-wait" },
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          settleSessionInterruptions: async () => ({ action: "continue" }),
          runAgentTurn: async (input: { attemptId: string; trigger: { kind: string } }) => {
            if (input.trigger.kind !== "approval")
              return { status: "unclaimed", reason: "no-work" };
            resumed = true;
            return { status: "idle", turnId: "t", attemptId: input.attemptId };
          },
        },
        { parkAfterMs: 500 },
      );
      const run = worker.run();
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        await waitFor(async () => {
          const row = await readOrchestratorSession(database.db, s.sessionId);
          return (
            row !== null && row.leaseOwner === null && row.nextWakeAtMs === Number.POSITIVE_INFINITY
          );
        });
        // Parked on a signal is still open (as its Temporal workflow would be).
        expect(await postgresSessionClosed(database.db, s.workflowId)).toBe(false);
        approved = "approval-event";
        await handle.signal("approvalDecision", "approval-event");
        await handle.result();
        expect(resumed).toBe(true);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "a Pause cancels a turn running in another process at once (TRY_CANCEL)",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      let paused = false;
      let reason: unknown;
      let started = false;
      const { observability, stages } = recordingObservability();
      const activities = {
        peekSessionWork: async () => (paused ? { kind: "idle" } : { kind: "runnable" }),
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: paused ? "paused" : "stale" }),
        recoverDispatch: async () => ({ action: "recovering" }),
        runAgentTurn: async (input: { attemptId: string }) => {
          started = true;
          const signal = currentActivityContext()?.cancellationSignal;
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          reason = signal?.reason;
          return { status: "cancelled", turnId: "t", attemptId: input.attemptId };
        },
      };
      // Two processes: the coordinator and the turn runner never share memory.
      const control = postgresTestWorker(database, taskQueue, activities, {
        roles: ["control"],
        owner: "control-process",
        observability,
      });
      const turns = postgresTestWorker(database, taskQueue, activities, {
        roles: ["turn"],
        owner: "turn-process",
        observability,
        // Renewal alone would take a while; the NOTIFY must stop it first.
        renewEveryMs: 2_500,
        leaseMs: 10_000,
      });
      const runs = [control.run(), turns.run()];
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        await waitFor(() => started);
        paused = true;
        const pausedAt = Date.now();
        await handle.signal("sessionControl");
        await waitFor(() => reason !== undefined, { timeoutMs: 10_000 });
        expect(Date.now() - pausedAt).toBeLessThan(2_000);
        expect(String((reason as { message?: string })?.message ?? reason)).toContain("CANCELLED");
        await handle.result();
        // TRY_CANCEL: the loop stopped observing the turn when it asked for
        // the cancel, so the run can close before the turn worker records
        // the cancelled outcome (where cancel_to_stop is observed).
        await waitFor(() => stages.some((entry) => entry.stage === "cancel_to_stop"), {
          timeoutMs: 5_000,
        });
      } finally {
        control.shutdown();
        turns.shutdown();
        await Promise.all(runs);
      }
    },
    testTimeoutMs,
  );

  test(
    "a turn worker that dies mid-turn is declared lost and recoverDispatch runs once",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const recoveries: Array<{ attemptId: string; timeoutType: string }> = [];
      let attempts = 0;
      const activities = {
        peekSessionWork: async () =>
          recoveries.length > 0 && attempts > 1 ? { kind: "idle" } : { kind: "runnable" },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => ({ action: "failed" }),
        settleSessionInterruptions: async () => ({ action: "continue" }),
        recoverDispatch: async (input: { attemptId: string; timeoutType: string }) => {
          recoveries.push(input);
          return { action: "recovering" };
        },
        runAgentTurn: async (input: { attemptId: string }) => {
          attempts += 1;
          return { status: "idle", turnId: "t", attemptId: input.attemptId };
        },
      };
      // Control only: the dead turn worker below is a pickup that is never renewed.
      const control = postgresTestWorker(database, taskQueue, activities, {
        roles: ["control"],
        sweepEveryMs: 250,
      });
      const run = control.run();
      let turns: ReturnType<typeof postgresTestWorker> | undefined;
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        const holder: { dead?: Awaited<ReturnType<typeof pickupOrchestratorTurnDispatch>> } = {};
        await waitFor(async () => {
          holder.dead = await pickupOrchestratorTurnDispatch(database.db, {
            taskQueue: `${taskQueue}-turns`,
            owner: "dead-turn-worker",
            leaseMs: 1_000,
          });
          return holder.dead !== null;
        });
        const dead = holder.dead;
        attempts += 1;
        // The sweeper marks it lost; the loop gets ActivityFailure(TimeoutFailure HEARTBEAT).
        await waitFor(() => recoveries.length === 1, { timeoutMs: 15_000 });
        expect(recoveries[0]).toMatchObject({
          attemptId: dead!.attemptId,
          timeoutType: "HEARTBEAT",
        });
        expect((await readOrchestratorTurnDispatch(database.db, dead!.id))?.state).toBe("lost");
        // The recovered turn is dispatched again and runs on a live worker.
        turns = postgresTestWorker(database, taskQueue, activities, { roles: ["turn"] });
        void turns.run();
        await handle.result();
        expect(recoveries).toHaveLength(1);
        expect(attempts).toBe(2);
      } finally {
        control.shutdown();
        turns?.shutdown();
        await run;
        await turns?.run();
      }
    },
    testTimeoutMs,
  );

  test(
    "a coordinator restarted mid-dispatch re-attaches to the running turn and never dispatches it twice",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const queue = ["only"];
      let runs = 0;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const activities = queueActivities(queue, async () => {
        runs += 1;
        await gate;
      });
      const turns = postgresTestWorker(database, taskQueue, activities, { roles: ["turn"] });
      const firstPool = database.pool();
      const first = postgresTestWorker(database, taskQueue, activities, {
        roles: ["control"],
        db: firstPool.db,
        leaseMs: 3_000,
        withoutNotifications: true,
      });
      const turnRun = turns.run();
      const firstRun = first.run();
      let second: ReturnType<typeof postgresTestWorker> | undefined;
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        await waitFor(() => runs === 1);
        // The first coordinator dies while its turn runs.
        await firstPool.close();
        second = postgresTestWorker(database, taskQueue, activities, { roles: ["control"] });
        void second.run();
        // The second claims the session after the lease ran out and waits on the same dispatch.
        await waitFor(
          async () => {
            const row = await readOrchestratorSession(database.db, s.sessionId);
            return row?.leaseOwner === second!.coordinator!.owner;
          },
          { timeoutMs: 15_000 },
        );
        release();
        await handle.result();
        expect(runs).toBe(1);
        const dispatches = await rawRows<{ n: number }>(
          database.db,
          sql`select count(*)::int as n from orchestrator_turn_dispatches where session_id = ${s.sessionId}::uuid`,
        );
        expect(dispatches[0]?.n).toBe(1);
      } finally {
        release();
        first.shutdown();
        turns.shutdown();
        second?.shutdown();
        await Promise.allSettled([firstRun, turnRun, second?.run()]);
      }
    },
    testTimeoutMs,
  );

  test(
    "the sweeper declares an expired dispatch lost and makes its session due",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const target = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      const [claim] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "c",
        leaseMs: 30_000,
        limit: 1,
      });
      const id = crypto.randomUUID();
      expect(
        await insertOrchestratorTurnDispatch(db, {
          id,
          attemptId: crypto.randomUUID(),
          sessionId: target.sessionId,
          workflowRunId: claim!.runId!,
          epoch: claim!.epoch,
          owner: "c",
          leaseMs: 30_000,
          taskQueue: `${taskQueue}-turns`,
          input: {},
        }),
      ).toBe(true);
      const picked = await pickupOrchestratorTurnDispatch(db, {
        taskQueue: `${taskQueue}-turns`,
        owner: "w",
        leaseMs: 200,
      });
      expect(picked?.id).toBe(id);
      await abandonOrchestratorSessionLease(db, {
        sessionId: target.sessionId,
        epoch: claim!.epoch,
        owner: "c",
      });
      await new Promise((resolve) => setTimeout(resolve, 400));
      await sweepOrchestratorTurnDispatches(db, { retentionMs: 60_000, purgeLimit: 10 });
      expect((await readOrchestratorTurnDispatch(db, id))?.state).toBe("lost");
      const row = await readOrchestratorSession(db, target.sessionId);
      expect(row?.nextWakeAtMs).not.toBeNull();
      expect(row!.nextWakeAtMs!).toBeLessThanOrEqual(row!.nowMs);
    },
    testTimeoutMs,
  );

  test(
    "claims and turn settlement cost the rows they touch, not every live loop or running turn",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const turnQueue = `${taskQueue}-turns`;
      // Live loops (leased, still due: a claimed row keeps next_wake_at) and
      // running turns of one worker. Enough of them that reading the whole
      // table is clearly dearer than the index: with 400 the two were a tie,
      // decided by how much the tests before this one had grown the index.
      const live = 4_000;
      await rawRows(
        db,
        sql`insert into orchestrator_sessions (session_id, account_id, workspace_id, workflow_id,
            task_queue, backend, epoch, lease_owner, lease_expires_at, next_wake_at)
          select gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'session-' || g, ${taskQueue},
            'postgres', 1, 'busy', now() + interval '1 hour', now() - interval '1 second'
          from generate_series(1, ${live}) g returning session_id`,
      );
      await rawRows(
        db,
        sql`insert into orchestrator_turn_dispatches (id, attempt_id, session_id, account_id,
            workspace_id, workflow_id, workflow_run_id, coordinator_epoch, task_queue, state, input,
            worker_lease_owner, worker_lease_expires_at, started_at)
          select gen_random_uuid(), gen_random_uuid(), s.session_id, s.account_id, s.workspace_id,
            s.workflow_id, 'pg:x', 1, ${turnQueue}, 'running', '{}'::jsonb, 'w', now() + interval '1 hour', now()
          from orchestrator_sessions s where s.task_queue = ${taskQueue} returning id`,
      );
      const target = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      await database.analyze("orchestrator_sessions", "orchestrator_turn_dispatches");
      // Plans are checked as the driver runs them after a few executions:
      // prepared, generic (bound values do not steer the index choice).
      const rowsVisited = async (parameters: string, statement: string, values: string[]) => {
        const name = `review_${crypto.randomUUID().replaceAll("-", "")}`;
        const literals = values.map((value) => `'${value.replaceAll("'", "''")}'`).join(", ");
        const [plan] = await db.transaction(async (tx) => {
          await tx.execute(sql`set local plan_cache_mode = force_generic_plan`);
          await tx.execute(sql.raw(`prepare ${name}(${parameters}) as ${statement}`));
          const result = await rawRows<{ "QUERY PLAN": unknown }>(
            tx,
            sql.raw(`explain (analyze, format json) execute ${name}(${literals})`),
          );
          await tx.execute(sql.raw(`deallocate ${name}`));
          return result;
        });
        let visited = 0;
        const walk = (node: Record<string, unknown>) => {
          visited +=
            Number(node["Actual Rows"] ?? 0) * Number(node["Actual Loops"] ?? 1) +
            Number(node["Rows Removed by Filter"] ?? 0) +
            Number(node["Rows Removed by Join Filter"] ?? 0);
          for (const child of (node.Plans as Record<string, unknown>[] | undefined) ?? [])
            walk(child);
        };
        const root = (plan!["QUERY PLAN"] as Array<{ Plan: Record<string, unknown> }>)[0]!.Plan;
        walk(root);
        return visited;
      };
      // The free-row claim (run on every wake) reads only the due row.
      const claimVisited = await rowsVisited(
        "text",
        `select session_id from orchestrator_sessions
          where backend = 'postgres' and task_queue = $1
            and lease_owner is null and next_wake_at is not null and next_wake_at <= now()
          order by next_wake_at limit 64`,
        [taskQueue],
      );
      expect(claimVisited).toBeLessThan(live / 4);
      const [claim] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "c",
        leaseMs: 30_000,
        limit: 64,
      });
      expect(claim?.sessionId).toBe(target.sessionId);
      const [one] = await rawRows<{ id: string; session_id: string }>(
        db,
        sql`select id, session_id from orchestrator_turn_dispatches where task_queue = ${turnQueue} limit 1`,
      );
      const completeVisited = await rowsVisited(
        "uuid, uuid, text",
        `update orchestrator_turn_dispatches set state = 'completed', worker_lease_owner = null,
            worker_lease_expires_at = null, finished_at = now()
          where id = $1 and session_id = $2 and state = 'running' and worker_lease_owner = $3`,
        [one!.id, one!.session_id, "w"],
      );
      expect(completeVisited).toBeLessThan(live / 4);
      const processedVisited = await rowsVisited(
        "uuid, uuid",
        `update orchestrator_turn_dispatches set outcome_processed_at = now()
          where id = $1 and session_id = $2 and outcome_processed_at is null`,
        [one!.id, one!.session_id],
      );
      expect(processedVisited).toBeLessThan(live / 4);
      // A crashed owner's loops are still taken over by the full claim.
      await rawRows(
        db,
        sql`update orchestrator_sessions set lease_expires_at = now() - interval '1 second'
          where task_queue = ${taskQueue} and lease_owner = 'busy' returning session_id`,
      );
      const taken = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "d",
        leaseMs: 30_000,
        limit: 10,
        takeoverExpired: true,
      });
      expect(taken).toHaveLength(10);
      expect(
        await claimDueOrchestratorSessions(db, {
          taskQueue,
          owner: "e",
          leaseMs: 30_000,
          limit: 10,
        }),
      ).toEqual([]);
    },
    testTimeoutMs,
  );

  test(
    "a rollback flip waits for a cancelled turn that still runs",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const target = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      const [claim] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "c",
        leaseMs: 30_000,
        limit: 1,
      });
      const id = crypto.randomUUID();
      expect(
        await insertOrchestratorTurnDispatch(db, {
          id,
          attemptId: crypto.randomUUID(),
          sessionId: target.sessionId,
          workflowRunId: claim!.runId!,
          epoch: claim!.epoch,
          owner: "c",
          leaseMs: 30_000,
          taskQueue: `${taskQueue}-turns`,
          input: {},
        }),
      ).toBe(true);
      await pickupOrchestratorTurnDispatch(db, {
        taskQueue: `${taskQueue}-turns`,
        owner: "w",
        leaseMs: 30_000,
      });
      // TRY_CANCEL: the loop stops observing the turn and closes.
      await requestOrchestratorTurnCancel(db, id);
      expect(
        await releaseOrchestratorSession(db, {
          sessionId: target.sessionId,
          epoch: claim!.epoch,
          owner: "c",
          counters: claim!.counters,
          nextWakeAtMs: null,
        }),
      ).toBe(true);
      // The turn has not stopped yet, so Temporal must not start the session.
      expect(await orchestratorSessionHasUnprocessedDispatch(db, target.sessionId)).toBe(true);
      expect(await flipOrchestratorSessionToTemporal(db, { sessionId: target.sessionId })).toBe(
        false,
      );
      await completeOrchestratorTurnDispatch(db, {
        id,
        sessionId: target.sessionId,
        owner: "w",
        state: "cancelled",
        failure: { kind: "cancelled" },
      });
      expect(await orchestratorSessionHasUnprocessedDispatch(db, target.sessionId)).toBe(false);
      expect(await flipOrchestratorSessionToTemporal(db, { sessionId: target.sessionId })).toBe(
        true,
      );
    },
    testTimeoutMs,
  );

  test(
    "a dispatch racing a rollback flip on an expired lease never lets both succeed",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const target = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      const [claim] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "c",
        leaseMs: 100,
        limit: 1,
      });
      // The lease expired but nobody took it over: the loop may still dispatch.
      await new Promise((resolve) => setTimeout(resolve, 250));
      let flip: Promise<boolean> | undefined;
      const inserted = await db.transaction(async (tx) => {
        const ok = await insertOrchestratorTurnDispatch(tx, {
          id: crypto.randomUUID(),
          attemptId: crypto.randomUUID(),
          sessionId: target.sessionId,
          workflowRunId: claim!.runId!,
          epoch: claim!.epoch,
          owner: "c",
          leaseMs: 30_000,
          taskQueue: `${taskQueue}-turns`,
          input: {},
        });
        // The flip starts while the dispatch is uncommitted.
        flip = flipOrchestratorSessionToTemporal(db, { sessionId: target.sessionId });
        await new Promise((resolve) => setTimeout(resolve, 300));
        return ok;
      });
      expect(inserted).toBe(true);
      expect(await flip!).toBe(false);
      expect((await readOrchestratorSession(db, target.sessionId))?.backend).toBe("postgres");
    },
    testTimeoutMs,
  );

  test(
    "a Temporal run denied by a handover request moves the session to Postgres and passes its wake on",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const target = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      // A live Temporal run peeks: allowed, recorded as Temporal-owned.
      expect(await orchestratorTemporalPeekFence(db, target)).toBe(true);
      const owned = await readOrchestratorSession(db, target.sessionId);
      expect(owned?.backend).toBe("temporal");
      expect(owned?.nextWakeAtMs).toBeNull();
      // The migration sweep asks it to hand over; its next peek is denied.
      expect(await requestOrchestratorSessionHandover(db, { ...target, backend: "temporal" })).toBe(
        true,
      );
      expect(await orchestratorTemporalPeekFence(db, target)).toBe(false);
      const moved = await readOrchestratorSession(db, target.sessionId);
      expect(moved?.backend).toBe("postgres");
      expect(moved?.handoverRequested).toBe(false);
      expect(moved?.epoch).toBe(owned!.epoch + 1);
      expect(moved?.nextWakeAtMs).not.toBeNull();
      expect(moved!.nextWakeAtMs!).toBeLessThanOrEqual(moved!.nowMs);
      // A later stale Temporal run is denied too and only wakes the Postgres loop.
      expect(await orchestratorTemporalPeekFence(db, target)).toBe(false);
      const woken = await readOrchestratorSession(db, target.sessionId);
      expect(woken?.backend).toBe("postgres");
      expect(woken?.epoch).toBe(moved!.epoch);
      expect(woken?.counters.wake).toBe(moved!.counters.wake + 1);
      const [claim] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "c",
        leaseMs: 30_000,
        limit: 1,
      });
      expect(claim?.sessionId).toBe(target.sessionId);
    },
    testTimeoutMs,
  );

  test(
    "a database outage longer than the turn lease does not declare a live turn lost",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const queue = ["only"];
      let runs = 0;
      let processedOutcomes = 0;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const activities = {
        ...queueActivities(queue, async () => {
          runs += 1;
          await gate;
        }),
        recoverDispatch: async () => {
          throw new Error("a live turn must never be recovered");
        },
      };
      // Every process loses the database at once (a failover): the turn
      // runner and the coordinator with its sweeper.
      const turnDb = outageDatabase(database.db);
      const controlDb = outageDatabase(database.db);
      const options = { leaseMs: 2_000, renewEveryMs: 500, renewRetryMs: 200, sweepEveryMs: 200 };
      const turns = postgresTestWorker(database, taskQueue, activities, {
        ...options,
        roles: ["turn"],
        db: turnDb.db,
      });
      const control = postgresTestWorker(database, taskQueue, activities, {
        ...options,
        roles: ["control"],
        db: controlDb.db,
      });
      const runsDone = [turns.run(), control.run()];
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        await waitFor(() => runs === 1);
        // Out for 1.5 leases: every turn lease in the database expires, but
        // the worker stops a turn only after two leases without a renewal.
        turnDb.outage = true;
        controlDb.outage = true;
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        const [expired] = await rawRows<{ expired: boolean }>(
          database.db,
          sql`select worker_lease_expires_at < now() as expired from orchestrator_turn_dispatches
            where session_id = ${s.sessionId}::uuid`,
        );
        expect(expired?.expired).toBe(true);
        turnDb.outage = false;
        controlDb.outage = false;
        // The sweeper waits a full healthy lease; the runner renews within a retry.
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        const [dispatch] = await rawRows<{ state: string }>(
          database.db,
          sql`select state from orchestrator_turn_dispatches where session_id = ${s.sessionId}::uuid`,
        );
        expect(dispatch?.state).toBe("running");
        release();
        await handle.result();
        const rows = await rawRows<{ state: string; processed: boolean }>(
          database.db,
          sql`select state, outcome_processed_at is not null as processed
            from orchestrator_turn_dispatches where session_id = ${s.sessionId}::uuid`,
        );
        processedOutcomes = rows.filter((row) => row.processed).length;
        expect(rows).toEqual([{ state: "completed", processed: true }]);
        expect(processedOutcomes).toBe(1);
        expect(runs).toBe(1);
      } finally {
        release();
        turnDb.outage = false;
        controlDb.outage = false;
        turns.shutdown();
        control.shutdown();
        await Promise.allSettled(runsDone);
      }
    },
    testTimeoutMs,
  );

  test(
    "a dead turn worker is recovered within about one turn lease plus a sweep interval",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const turnLeaseMs = 2_000;
      const sweepEveryMs = 500;
      const recoveredAt: number[] = [];
      let attempts = 0;
      const activities = {
        peekSessionWork: async () =>
          recoveredAt.length > 0 && attempts > 1 ? { kind: "idle" } : { kind: "runnable" },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => ({ action: "failed" }),
        settleSessionInterruptions: async () => ({ action: "continue" }),
        recoverDispatch: async () => {
          recoveredAt.push(Date.now());
          return { action: "recovering" };
        },
        runAgentTurn: async (input: { attemptId: string }) => {
          attempts += 1;
          return { status: "idle", turnId: "t", attemptId: input.attemptId };
        },
      };
      const control = postgresTestWorker(database, taskQueue, activities, {
        roles: ["control"],
        turnLeaseMs,
        sweepEveryMs,
      });
      const run = control.run();
      let turns: ReturnType<typeof postgresTestWorker> | undefined;
      try {
        // The coordinator has been healthy for longer than a turn lease (a
        // steady-state fleet), so only the lease and the sweep cadence count.
        await new Promise((resolve) => setTimeout(resolve, turnLeaseMs + 200));
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        const holder: { dead?: Awaited<ReturnType<typeof pickupOrchestratorTurnDispatch>> } = {};
        await waitFor(async () => {
          holder.dead = await pickupOrchestratorTurnDispatch(database.db, {
            taskQueue: `${taskQueue}-turns`,
            owner: "dead-turn-worker",
            leaseMs: turnLeaseMs,
          });
          return holder.dead !== null;
        });
        // The worker dies right after its last renewal (the pickup).
        const diedAt = Date.now();
        // Its lease ends one turn lease after the pickup statement's own
        // database time (started_at = now()), which can be well before this
        // process saw the result on a loaded host.
        const leaseEndsAt = holder.dead!.startedAtMs! + turnLeaseMs;
        attempts += 1;
        await waitFor(() => recoveredAt.length === 1, { timeoutMs: 15_000, intervalMs: 20 });
        const recoveryMs = recoveredAt[0]! - diedAt;
        console.info(
          `dead turn worker recovered ${recoveryMs} ms after its last renewal (turn lease ${turnLeaseMs} ms, sweep every ${sweepEveryMs} ms)`,
        );
        // Never declared lost before its lease ended.
        expect(recoveredAt[0]!).toBeGreaterThanOrEqual(leaseEndsAt - 100);
        expect(recoveryMs).toBeLessThan(turnLeaseMs + sweepEveryMs + 1_000);
        turns = postgresTestWorker(database, taskQueue, activities, { roles: ["turn"] });
        void turns.run();
        await handle.result();
        expect(attempts).toBe(2);
      } finally {
        control.shutdown();
        turns?.shutdown();
        await run;
        await turns?.run();
      }
    },
    testTimeoutMs,
  );

  test(
    "outcome processing and cancellation are fenced by the loop's claim",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const target = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      const [claim] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "a",
        leaseMs: 30_000,
        limit: 1,
      });
      const insert = async () => {
        const id = crypto.randomUUID();
        expect(
          await insertOrchestratorTurnDispatch(db, {
            id,
            attemptId: crypto.randomUUID(),
            sessionId: target.sessionId,
            workflowRunId: claim!.runId!,
            epoch: claim!.epoch,
            owner: "a",
            leaseMs: 30_000,
            taskQueue: `${taskQueue}-turns`,
            input: {},
          }),
        ).toBe(true);
        return id;
      };
      const finished = await insert();
      await pickupOrchestratorTurnDispatch(db, {
        taskQueue: `${taskQueue}-turns`,
        owner: "w",
        leaseMs: 30_000,
      });
      await completeOrchestratorTurnDispatch(db, {
        id: finished,
        sessionId: target.sessionId,
        owner: "w",
        state: "completed",
        result: {},
      });
      // A takeover moves the epoch: the stale loop may neither process nor
      // cancel. (The dispatch insert renewed the lease; expire it.)
      await rawRows(
        db,
        sql`update orchestrator_sessions set lease_expires_at = now() - interval '1 second'
          where session_id = ${target.sessionId}::uuid returning session_id`,
      );
      const [takeover] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "b",
        leaseMs: 30_000,
        limit: 1,
        takeoverExpired: true,
      });
      expect(takeover?.epoch).toBe(claim!.epoch + 1);
      const stale = { epoch: claim!.epoch, owner: "a" };
      const current = { epoch: takeover!.epoch, owner: "b" };
      expect(
        await markOrchestratorTurnDispatchProcessed(
          db,
          { id: finished, sessionId: target.sessionId },
          stale,
        ),
      ).toBe(false);
      expect((await readOrchestratorTurnDispatch(db, finished))?.outcomeProcessed).toBe(false);
      expect(await requestOrchestratorTurnCancel(db, finished, stale)).toBe(false);
      expect((await readOrchestratorTurnDispatch(db, finished))?.cancelRequested).toBe(false);
      // The current claim processes it, and a retry of the same call still answers true.
      expect(
        await markOrchestratorTurnDispatchProcessed(
          db,
          { id: finished, sessionId: target.sessionId },
          current,
        ),
      ).toBe(true);
      expect(
        await markOrchestratorTurnDispatchProcessed(
          db,
          { id: finished, sessionId: target.sessionId },
          current,
        ),
      ).toBe(true);
      expect(
        await markOrchestratorTurnDispatchProcessed(
          db,
          { id: finished, sessionId: target.sessionId },
          stale,
        ),
      ).toBe(false);
    },
    testTimeoutMs,
  );

  test(
    "a claim poll reads only unleased due rows; expired leases wait for the takeover scan",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const leased = Array.from({ length: 50 }, () => ({
        ...scope(),
        workflowId: `session-${crypto.randomUUID()}`,
        taskQueue,
      }));
      for (const target of leased) {
        await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      }
      expect(
        await claimDueOrchestratorSessions(db, {
          taskQueue,
          owner: "a",
          leaseMs: 30_000,
          limit: 100,
        }),
      ).toHaveLength(50);
      // Signals to running loops keep their rows due while leased.
      for (const target of leased.slice(0, 10)) {
        await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      }
      const due = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...due, kind: "queueChanged", start: true });
      const claimed = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "b",
        leaseMs: 30_000,
        limit: 100,
      });
      expect(claimed.map((row) => row.sessionId)).toEqual([due.sessionId]);
      expect(claimed[0]!.takeover).toBe(false);
      await rawRows(
        db,
        sql`update orchestrator_sessions set lease_expires_at = now() - interval '1 second'
          where session_id = ${leased[0]!.sessionId}::uuid returning session_id`,
      );
      expect(
        await claimDueOrchestratorSessions(db, {
          taskQueue,
          owner: "b",
          leaseMs: 30_000,
          limit: 100,
        }),
      ).toEqual([]);
      const takeover = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "b",
        leaseMs: 30_000,
        limit: 100,
        takeoverExpired: true,
      });
      expect(takeover.map((row) => row.sessionId)).toEqual([leased[0]!.sessionId]);
      expect(takeover[0]!.takeover).toBe(true);
    },
    testTimeoutMs,
  );

  test(
    "a recorded hold survives the Temporal peek fence and blocks a rollback flip until it ends",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const target = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      const [claim] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "c",
        leaseMs: 30_000,
        limit: 1,
      });
      const holdUntilMs = Date.now() + 1_500;
      expect(
        await releaseOrchestratorSession(db, {
          sessionId: target.sessionId,
          epoch: claim!.epoch,
          owner: "c",
          counters: claim!.counters,
          nextWakeAtMs: holdUntilMs,
          holdUntilMs,
        }),
      ).toBe(true);
      // A stale Temporal run peeks: denied, and the hold is kept.
      expect(await orchestratorTemporalPeekFence(db, target)).toBe(false);
      const held = await readOrchestratorSession(db, target.sessionId);
      expect(held?.holdUntilMs).not.toBeNull();
      expect(held?.counters.wake).toBe(claim!.counters.wake);
      expect(Math.abs(held!.nextWakeAtMs! - holdUntilMs)).toBeLessThan(5);
      // The rollback flip waits for the hold.
      expect(await flipOrchestratorSessionToTemporal(db, { sessionId: target.sessionId })).toBe(
        false,
      );
      await new Promise((resolve) => setTimeout(resolve, 1_700));
      expect(await flipOrchestratorSessionToTemporal(db, { sessionId: target.sessionId })).toBe(
        true,
      );
    },
    testTimeoutMs,
  );

  test(
    "the drain check counts Temporal-owned work and the quiet rule keeps Temporal attempts pending",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const owed = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      const handover = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      expect(await orchestratorTemporalDrainCounts(db, { taskQueue })).toEqual({
        startOwed: 0,
        handoverPending: 0,
      });
      // A Temporal-owned row owed a start (a rollback flip not yet settled).
      await orchestratorTemporalPeekFence(db, owed);
      await rawRows(
        db,
        sql`update orchestrator_sessions set next_wake_at = now()
          where session_id = ${owed.sessionId}::uuid returning session_id`,
      );
      await orchestratorTemporalPeekFence(db, handover);
      await requestOrchestratorSessionHandover(db, { ...handover, backend: "temporal" });
      expect(await orchestratorTemporalDrainCounts(db, { taskQueue })).toEqual({
        startOwed: 1,
        handoverPending: 1,
      });
      // The marker: the first record reports whether the drain phase ran.
      const first = await recordOrchestratorCutoverMarker(db);
      const again = await recordOrchestratorCutoverMarker(db);
      expect(again.existed).toBe(true);
      expect(first.existed === false || first.existed === true).toBe(true);
      // Just seen: Temporal turns may still run.
      await recordOrchestratorTemporalEngineSeen(db);
      expect((await recordOrchestratorCutoverMarker(db)).temporalEngineSeen).toBe(true);
      expect(
        await orchestratorTemporalEngineQuiet(db, { quietMs: 60_000, unrecordedMs: 60_000 }),
      ).toBe(false);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(
        await orchestratorTemporalEngineQuiet(db, { quietMs: 100, unrecordedMs: 60_000 }),
      ).toBe(true);
    },
    testTimeoutMs,
  );
  test(
    "running turns do not hold loop slots: six turns run at once under a cap of two loops",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const sessions = Array.from({ length: 6 }, () => ({
        ...scope(),
        workflowId: `session-${crypto.randomUUID()}`,
      }));
      const queues = new Map(sessions.map((s) => [s.sessionId, ["only"]]));
      const calls = new Map<string, number>();
      const running = new Set<string>();
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async (input: { sessionId: string }) =>
            (queues.get(input.sessionId)?.length ?? 0) > 0
              ? { kind: "runnable" }
              : { kind: "idle" },
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          settleSessionInterruptions: async () => ({ action: "continue" }),
          runAgentTurn: async (input: { sessionId: string; attemptId: string }) => {
            calls.set(input.sessionId, (calls.get(input.sessionId) ?? 0) + 1);
            running.add(input.sessionId);
            await gate;
            running.delete(input.sessionId);
            const item = queues.get(input.sessionId)?.shift();
            if (!item) return { status: "unclaimed", reason: "no-work" };
            return { status: "idle", turnId: item, attemptId: input.attemptId };
          },
        },
        { maxConcurrentLoops: 2, parkTurnAfterMs: 200 },
      );
      const run = worker.run();
      try {
        const client = postgresSessionClient(database.db);
        const handles = await Promise.all(
          sessions.map((s) =>
            client.workflow.start("sessionWorkflow", {
              taskQueue,
              workflowId: s.workflowId,
              args: [s],
            }),
          ),
        );
        // Every turn runs at once although only two loops fit: loops park
        // while their turn runs and give the slot to the next session.
        await waitFor(() => running.size === sessions.length, { timeoutMs: 20_000 });
        expect(worker.coordinator!.activeLoops).toBeLessThanOrEqual(2);
        release();
        await orchestratorResultsWithin(database.db, handles, 30_000);
        // Each settled turn was processed by a re-attaching claim, never dispatched twice.
        for (const s of sessions) expect(calls.get(s.sessionId)).toBe(1);
      } finally {
        release();
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "a message sent while a parked turn runs is not stranded when that turn fails",
    async () => {
      // Review proof (pgorch/review-concurrency, round 2). The loop parks while
      // its turn runs; a message arrives meanwhile; the turn then fails. The
      // re-attaching claim processes the failure (runTurn false) and must peek
      // again, as the Temporal run does (its close version predates the turn).
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const queue = ["first"];
      const ran: string[] = [];
      let started = false;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async () => (queue.length > 0 ? { kind: "runnable" } : { kind: "idle" }),
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          settleSessionInterruptions: async () => ({ action: "continue" }),
          runAgentTurn: async (input: { attemptId: string }) => {
            const item = queue.shift();
            if (!item) return { status: "unclaimed", reason: "no-work" };
            ran.push(item);
            if (item === "first") {
              started = true;
              await gate;
              return { status: "failed", turnId: item, attemptId: input.attemptId };
            }
            return { status: "idle", turnId: item, attemptId: input.attemptId };
          },
        },
        { parkTurnAfterMs: 200 },
      );
      const run = worker.run();
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        await waitFor(() => started);
        await waitFor(async () => {
          const row = await readOrchestratorSession(database.db, s.sessionId);
          return row?.leaseOwner === null && row.nextWakeAtMs !== null;
        });
        // The person sends a second message while the first turn runs.
        queue.push("second");
        await handle.signal("userMessage", "event-2");
        await new Promise((resolve) => setTimeout(resolve, 500));
        release();
        await handle.result();
        // The queued message ran; the loop did not close with it pending.
        expect(ran).toEqual(["first", "second"]);
      } finally {
        release();
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "a loop parked while its turn runs gets a deadline on the database clock when the app clock is behind",
    async () => {
      // Review finding (four-way review, P3 #5): park deadlines are compared
      // with the database's now(). Written from an app clock 2 minutes behind,
      // the safety-net deadline was already due and the loop was reclaimed
      // about every claim poll while its turn ran.
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      let started = false;
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const realNow = Date.now;
      Date.now = () => realNow() - 120_000;
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async () => (started ? { kind: "idle" } : { kind: "runnable" }),
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          settleSessionInterruptions: async () => ({ action: "continue" }),
          runAgentTurn: async (input: { attemptId: string }) => {
            started = true;
            await gate;
            return { status: "idle", turnId: "t", attemptId: input.attemptId };
          },
        },
        { parkTurnAfterMs: 200 },
      );
      const run = worker.run();
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        await waitFor(() => started);
        const parked = async () => {
          const row = await readOrchestratorSession(database.db, s.sessionId);
          return row?.leaseOwner === null && row.nextWakeAtMs !== null ? row : null;
        };
        await waitFor(async () => (await parked()) !== null);
        const row = (await parked())!;
        // Not due on the database clock: nothing claims it until the turn settles.
        expect(row.nextWakeAtMs!).toBeGreaterThan(row.nowMs + 30_000);
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        expect((await readOrchestratorSession(database.db, s.sessionId))?.epoch).toBe(row.epoch);
        release();
        await handle.result();
      } finally {
        Date.now = realNow;
        release();
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "a Pause during a parked running turn wakes the session and cancels the turn promptly",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      let paused = false;
      let reason: unknown;
      let started = false;
      const { observability, stages } = recordingObservability();
      const activities = {
        peekSessionWork: async () => (paused ? { kind: "idle" } : { kind: "runnable" }),
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: paused ? "paused" : "stale" }),
        recoverDispatch: async () => ({ action: "recovering" }),
        runAgentTurn: async (input: { attemptId: string }) => {
          started = true;
          const signal = currentActivityContext()?.cancellationSignal;
          await new Promise<void>((resolve) =>
            signal?.addEventListener("abort", () => resolve(), { once: true }),
          );
          reason = signal?.reason;
          return { status: "cancelled", turnId: "t", attemptId: input.attemptId };
        },
      };
      const control = postgresTestWorker(database, taskQueue, activities, {
        roles: ["control"],
        owner: "parking-control",
        observability,
        parkTurnAfterMs: 200,
      });
      const turns = postgresTestWorker(database, taskQueue, activities, {
        roles: ["turn"],
        owner: "parking-turns",
        observability,
        renewEveryMs: 2_500,
        leaseMs: 10_000,
      });
      const runs = [control.run(), turns.run()];
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        await waitFor(() => started);
        // The loop parked: no lease, a safety-net timer, the turn still running.
        await waitFor(async () => {
          const row = await readOrchestratorSession(database.db, s.sessionId);
          return row?.leaseOwner === null && row.nextWakeAtMs !== null;
        });
        expect(control.coordinator!.activeLoops).toBe(0);
        paused = true;
        const pausedAt = Date.now();
        await handle.signal("sessionControl");
        await waitFor(() => reason !== undefined, { timeoutMs: 10_000 });
        const cancelToStopMs = Date.now() - pausedAt;
        console.info(`pause during a parked turn: cancel-to-stop ${cancelToStopMs} ms`);
        expect(cancelToStopMs).toBeLessThan(2_000);
        expect(String((reason as { message?: string })?.message ?? reason)).toContain("CANCELLED");
        await handle.result();
        // Recorded once the turn runner's completion returns, which can come
        // after the paused loop has closed.
        await waitFor(() => stages.some((entry) => entry.stage === "cancel_to_stop"), {
          timeoutMs: 10_000,
        });
      } finally {
        control.shutdown();
        turns.shutdown();
        await Promise.all(runs);
      }
    },
    testTimeoutMs,
  );

  test(
    "retention reaches deleted sessions behind more than one page of live idle sessions",
    async () => {
      // Review proof (pgorch/review-concurrency, round 2). The retention pass
      // reads the 100 oldest idle rows and removes the deleted ones. Idle rows
      // of live sessions stay (correctly), so once the 100 oldest idle rows
      // all belong to live sessions, every pass reads the same page and no
      // deleted session behind it is ever removed.
      const db = database.db;
      const id = crypto.randomUUID();
      const context = await bootstrapWorkspace(db, {
        accountExternalSource: "test:orchestrator-retention",
        accountExternalId: `account:${id}`,
        accountName: "Retention account",
        workspaceExternalSource: "test:orchestrator-retention",
        workspaceExternalId: `workspace:${id}`,
        workspaceName: "Retention workspace",
        subjectId: `test:orchestrator-retention:${id}`,
        subjectLabel: "Retention",
      });
      const grant = context.workspaceGrants[0]!;
      const live = await createSession(db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        initialMessage: "still here",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      } as never);
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      // 120 idle rows of the live session's workspace that the pass keeps
      // (one real session per row).
      const liveIds: string[] = [live.id];
      for (let index = 1; index < 120; index += 1) {
        const session = await createSession(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          initialMessage: `still here ${index}`,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
        } as never);
        liveIds.push(session.id);
      }
      for (const [index, sessionId] of liveIds.entries()) {
        await rawRows(
          db,
          sql`insert into orchestrator_sessions (session_id, account_id, workspace_id, workflow_id,
              task_queue, backend, updated_at)
            values (${sessionId}::uuid, ${grant.accountId}::uuid, ${grant.workspaceId}::uuid,
              ${`session-${sessionId}`}, ${taskQueue}, 'postgres',
              now() - interval '2 days' + ${index} * interval '1 second')
            on conflict (session_id) do update set updated_at = excluded.updated_at,
              lease_owner = null, lease_expires_at = null, next_wake_at = null
            returning session_id`,
        );
      }
      // A deleted session's idle row, younger than every live idle row.
      const gone = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
      await rawRows(
        db,
        sql`insert into orchestrator_sessions (session_id, account_id, workspace_id, workflow_id,
            task_queue, backend, updated_at)
          values (${gone.sessionId}::uuid, ${gone.accountId}::uuid, ${gone.workspaceId}::uuid,
            ${gone.workflowId}, ${taskQueue}, 'postgres', now() - interval '1 day')
          returning session_id`,
      );
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async () => ({ kind: "idle" }),
          markSessionIdle: async () => undefined,
        },
        { roles: ["control"], retentionIdleMs: 400, statusEveryMs: 100 },
      );
      const run = worker.run();
      try {
        // Many retention passes (one per 100 ms status report).
        await waitFor(async () => !(await readOrchestratorSession(db, gone.sessionId)), {
          timeoutMs: 8_000,
        });
        for (const sessionId of liveIds) {
          expect(await readOrchestratorSession(db, sessionId)).not.toBeNull();
        }
      } finally {
        worker.shutdown();
        await run;
        await rawRows(
          db,
          sql`delete from orchestrator_sessions where task_queue = ${taskQueue} returning session_id`,
        );
      }
    },
    testTimeoutMs,
  );

  test(
    "one failing housekeeping statement does not stop dead-worker detection",
    async () => {
      // Review proof (pgorch/review-concurrency, round 2). Every failed
      // database call resets the coordinator's "healthy since", and the
      // sweeper only declares turns lost after a full turn lease of healthy
      // access. A statement that keeps failing for its own reason (here the
      // dispatch read every 250 ms; in production e.g. a statement timeout
      // on one slow query) keeps the process "unhealthy" although every
      // other call succeeds, so a dead turn worker's turn is never declared
      // lost and its session hangs.
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const recoveries: string[] = [];
      const activities = {
        peekSessionWork: async () =>
          recoveries.length > 0 ? { kind: "idle" } : { kind: "runnable" },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => ({ action: "failed" }),
        settleSessionInterruptions: async () => ({ action: "continue" }),
        recoverDispatch: async (input: { attemptId: string }) => {
          recoveries.push(input.attemptId);
          return { action: "exceeded" };
        },
      };
      // The control process's pool: every statement works except reads of
      // the dispatch table by id list (the coordinator's outcome poll).
      const flaky = new Proxy(database.db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver) as unknown;
          if (property === "execute" && typeof value === "function") {
            return (query: { queryChunks?: unknown[] }) => {
              const text = JSON.stringify(query?.queryChunks ?? "");
              if (
                text.includes("from orchestrator_turn_dispatches d") &&
                text.includes("jsonb_array_elements_text")
              ) {
                return Promise.reject(new Error("canceling statement due to statement timeout"));
              }
              return (value as (q: unknown) => unknown).call(target, query);
            };
          }
          return typeof value === "function" ? (value as Function).bind(target) : value;
        },
      }) as typeof database.db;
      const control = postgresTestWorker(database, taskQueue, activities, {
        roles: ["control"],
        db: flaky,
        sweepEveryMs: 250,
        dispatchPollMs: 250,
        leaseMs: 3_000,
        turnLeaseMs: 1_000,
        parkTurnAfterMs: 0,
      });
      const run = control.run();
      try {
        const client = postgresSessionClient(database.db);
        const s = { ...scope(), workflowId: `session-${crypto.randomUUID()}` };
        await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: s.workflowId,
          args: [s],
        });
        const holder: { dead?: Awaited<ReturnType<typeof pickupOrchestratorTurnDispatch>> } = {};
        await waitFor(async () => {
          holder.dead = await pickupOrchestratorTurnDispatch(database.db, {
            taskQueue: `${taskQueue}-turns`,
            owner: "dead-turn-worker",
            leaseMs: 500,
          });
          return holder.dead !== null;
        });
        // A healthy coordinator declares it lost after one turn lease (1 s).
        await waitFor(
          async () =>
            (await readOrchestratorTurnDispatch(database.db, holder.dead!.id))?.state === "lost",
          { timeoutMs: 10_000 },
        );
      } finally {
        control.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "retention removes idle rows of deleted sessions and keeps rows with pending work",
    async () => {
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      // A row whose session no longer exists (its workspace is gone), idle.
      const gone = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...gone, kind: "queueChanged", start: true });
      await rawRows(
        db,
        sql`update orchestrator_sessions set next_wake_at = null
          where session_id = ${gone.sessionId}::uuid returning session_id`,
      );
      // Same, but with a durable timer: a loop still owes it work.
      const timed = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...timed, kind: "queueChanged", start: true });
      await rawRows(
        db,
        sql`update orchestrator_sessions set next_wake_at = now() + interval '1 hour'
          where session_id = ${timed.sessionId}::uuid returning session_id`,
      );
      // The removal is a compare-and-set on the row's last change.
      const stale = await readOrchestratorSession(db, gone.sessionId);
      await new Promise((resolve) => setTimeout(resolve, 20));
      await rawRows(
        db,
        sql`update orchestrator_sessions set updated_at = now()
          where session_id = ${gone.sessionId}::uuid returning session_id`,
      );
      expect(
        await removeIdleOrchestratorSessions(db, [
          { sessionId: gone.sessionId, updatedAtMs: stale!.updatedAtMs },
        ]),
      ).toBe(0);
      const gauges: string[] = [];
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async () => ({ kind: "idle" }),
          markSessionIdle: async () => undefined,
        },
        {
          roles: ["control"],
          retentionIdleMs: 300,
          statusEveryMs: 100,
          observability: {
            setGauge: ((input: { name: string }) => void gauges.push(input.name)) as never,
          },
        },
      );
      const run = worker.run();
      try {
        await waitFor(async () => !(await readOrchestratorSession(db, gone.sessionId)), {
          timeoutMs: 10_000,
        });
        expect(await readOrchestratorSession(db, timed.sessionId)).not.toBeNull();
        expect(gauges).toContain("opengeni_orchestrator_due_sessions");
        expect(gauges).toContain("opengeni_orchestrator_oldest_due_seconds");
      } finally {
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "hints are sent after commit, coalesced per window, and each distinct hint arrives",
    async () => {
      const source = database.notifications();
      const received: string[] = [];
      source.subscribe((event) => {
        if (event.type === "notification" && event.channel === "opengeni_orchestrator_wake") {
          if (event.sessionId) received.push(event.sessionId);
        }
      });
      await waitFor(() => source.connected());
      const before = orchestratorHintStats();
      const ids: string[] = Array.from({ length: 40 }, () => crypto.randomUUID());
      for (const id of ids) {
        // Each distinct hint twice: the duplicate is dropped within the window.
        for (let copy = 0; copy < 2; copy += 1) {
          sendOrchestratorHint(database.db, "opengeni_orchestrator_wake", {
            sessionId: id,
            taskQueue: "hint-test",
            leased: false,
          });
        }
      }
      await flushOrchestratorHints(database.db);
      const after = orchestratorHintStats();
      expect(after.hints - before.hints).toBe(ids.length);
      expect(after.statements - before.statements).toBe(1);
      await waitFor(() => ids.every((id) => received.includes(id)), { timeoutMs: 5_000 });
      expect(received.filter((id) => ids.includes(id))).toHaveLength(ids.length);
    },
    testTimeoutMs,
  );

  test(
    "a turn worker takes a burst of queued turns in batches up to its free slots, oldest first",
    async () => {
      const db = database.db;
      const taskQueue = `pickup-${crypto.randomUUID()}-turns`;
      const total = 500;
      await rawRows(
        db,
        sql`insert into orchestrator_turn_dispatches (id, attempt_id, session_id, account_id,
            workspace_id, workflow_id, workflow_run_id, coordinator_epoch, task_queue, state, input,
            queued_at)
          select gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
            gen_random_uuid(), 'session-pickup', 'pg:pickup', 1, ${taskQueue},
            'queued', '{}'::jsonb, now() - (${total} - g) * interval '1 millisecond'
          from generate_series(1, ${total}) g returning id`,
      );
      const startedAt = performance.now();
      let statements = 0;
      const taken: number[] = [];
      for (;;) {
        const rows = await pickupOrchestratorTurnDispatches(db, {
          taskQueue,
          owner: "batch",
          leaseMs: 60_000,
          limit: 32,
        });
        statements += 1;
        if (rows.length === 0) break;
        expect(rows.length).toBeLessThanOrEqual(32);
        for (const row of rows) {
          expect(row.state).toBe("running");
          taken.push(row.queuedAtMs);
        }
      }
      const elapsedMs = performance.now() - startedAt;
      console.info(
        `batched pickup: ${total} queued turns in ${statements} statements, ${elapsedMs.toFixed(0)} ms`,
      );
      expect(taken).toHaveLength(total);
      // Oldest first across batches.
      expect([...taken].sort((x, y) => x - y)).toEqual(taken);
      expect(statements).toBe(Math.ceil(total / 32) + 1);
    },
    testTimeoutMs,
  );

  test(
    "a turn runner starts a burst of queued turns in growing batches",
    async () => {
      const db = database.db;
      const taskQueue = `burst-${crypto.randomUUID()}-turns`;
      const total = 500;
      await rawRows(
        db,
        sql`insert into orchestrator_turn_dispatches (id, attempt_id, session_id, account_id,
            workspace_id, workflow_id, workflow_run_id, coordinator_epoch, task_queue, state, input,
            queued_at)
          select gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), gen_random_uuid(),
            gen_random_uuid(), 'session-burst', 'pg:burst', 1, ${taskQueue},
            'queued', '{"attemptId":"burst","turn":{}}'::jsonb, now()
          from generate_series(1, ${total}) g returning id`,
      );
      let started = 0;
      let release!: () => void;
      const released = new Promise<void>((resolve) => {
        release = resolve;
      });
      const runner = new PostgresTurnRunner({
        turn: ORCHESTRATOR_TURN_ACTIVITY,
        db,
        taskQueue,
        activities: {
          runAgentTurn: async () => {
            started += 1;
            await released;
            return { status: "idle" };
          },
        },
        admission: fixedTurnAdmission(total + 10),
        leaseMs: 60_000,
        renewEveryMs: 10_000,
        pollMs: 60_000,
      });
      const startedAt = performance.now();
      runner.start();
      try {
        await waitFor(() => started === total, { timeoutMs: 20_000 });
        const elapsedMs = performance.now() - startedAt;
        console.info(`burst: ${total} queued turns started in ${elapsedMs.toFixed(0)} ms`);
        expect(runner.runningTurns).toBe(total);
      } finally {
        release();
        await runner.shutdown();
      }
      const [left] = await rawRows<{ n: number }>(
        db,
        sql`select count(*)::int as n from orchestrator_turn_dispatches
          where task_queue = ${taskQueue} and state <> 'completed'`,
      );
      expect(left!.n).toBe(0);
    },
    testTimeoutMs,
  );

  test(
    "the sweeper keeps purging while batches are full and leaves payloads of retained rows",
    async () => {
      const db = database.db;
      const sessionId = crypto.randomUUID();
      const total = 1_200;
      await rawRows(
        db,
        sql`insert into orchestrator_turn_dispatches (id, attempt_id, session_id, account_id,
            workspace_id, workflow_id, workflow_run_id, coordinator_epoch, task_queue, state, input,
            result, queued_at, finished_at, outcome_processed_at)
          select gen_random_uuid(), gen_random_uuid(), ${sessionId}::uuid, gen_random_uuid(),
            gen_random_uuid(), 'session-retention', 'pg:retention', 1, 'retention-test-turns',
            'completed', '{"big":"payload"}'::jsonb, '{"ok":true}'::jsonb,
            now() - interval '5 hours', now() - interval '5 hours',
            now() - case when g % 2 = 0 then interval '4 hours' else interval '20 minutes' end
          from generate_series(1, ${total}) g returning id`,
      );
      const first = await sweepOrchestratorTurnDispatches(db, {
        retentionMs: 3 * 3_600_000,
        purgeLimit: 500,
        maxBatches: 1,
      });
      expect(first.purged).toBe(500);
      expect(first.backlogged).toBe(true);
      const rest = await sweepOrchestratorTurnDispatches(db, {
        retentionMs: 3 * 3_600_000,
        purgeLimit: 500,
        maxBatches: 20,
      });
      // The older half is past retention: the rest of it in one partial batch.
      expect(rest.purged).toBe(total / 2 - 500);
      expect(rest.backlogged).toBe(false);
      const [left] = await rawRows<{ rows: number; payloads: number }>(
        db,
        sql`select count(*)::int as rows,
            count(*) filter (where input <> 'null'::jsonb and result is not null)::int as payloads
          from orchestrator_turn_dispatches where session_id = ${sessionId}::uuid`,
      );
      // Retained rows keep their payloads: no compaction rewrite.
      expect(left).toEqual({ rows: total / 2, payloads: total / 2 });
    },
    testTimeoutMs,
  );

  test(
    "the purge backlog gauge keeps counting once a sweep that kept up starts failing",
    async () => {
      // Review proof (pgorch/review-concurrency, round 3). The status report
      // counts the purge backlog only while the last sweep left work behind.
      // A sweep that fails leaves that flag as it was, so once one sweep kept
      // up and the purge then keeps failing (a statement timeout on a grown
      // table, a lock), opengeni_orchestrator_purge_backlog reads 0 while
      // processed turns pile up past retention.
      const db = database.db;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const sessionId = crypto.randomUUID();
      let failPurge = false;
      const flaky = new Proxy(db, {
        get(target, property, receiver) {
          const value = Reflect.get(target, property, receiver) as unknown;
          if (property === "execute" && typeof value === "function") {
            return (query: { queryChunks?: unknown[] }) => {
              const text = JSON.stringify(query?.queryChunks ?? "");
              if (failPurge && text.includes("delete from orchestrator_turn_dispatches")) {
                return Promise.reject(new Error("canceling statement due to statement timeout"));
              }
              return (value as (q: unknown) => unknown).call(target, query);
            };
          }
          return typeof value === "function" ? (value as Function).bind(target) : value;
        },
      }) as typeof db;
      const backlog: number[] = [];
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async () => ({ kind: "idle" }),
          markSessionIdle: async () => undefined,
        },
        {
          roles: ["control"],
          db: flaky,
          sweepEveryMs: 100,
          statusEveryMs: 100,
          observability: {
            setGauge: ((input: { name: string; value: number }) => {
              if (input.name === "opengeni_orchestrator_purge_backlog") backlog.push(input.value);
            }) as never,
          },
        },
      );
      const run = worker.run();
      try {
        // Sweeps that keep up: the report stops counting the backlog.
        await new Promise((resolve) => setTimeout(resolve, 600));
        expect(backlog.at(-1)).toBe(0);
        failPurge = true;
        await rawRows(
          db,
          sql`insert into orchestrator_turn_dispatches (id, attempt_id, session_id, account_id,
              workspace_id, workflow_id, workflow_run_id, coordinator_epoch, task_queue, state, input,
              result, queued_at, finished_at, outcome_processed_at)
            select gen_random_uuid(), gen_random_uuid(), ${sessionId}::uuid, gen_random_uuid(),
              gen_random_uuid(), 'session-purge-gauge', 'pg:purge-gauge', 1, 'purge-gauge-turns',
              'completed', '{}'::jsonb, '{}'::jsonb, now() - interval '5 hours',
              now() - interval '5 hours', now() - interval '4 hours'
            from generate_series(1, 25) g returning id`,
        );
        // The purge now fails every pass: the backlog must show.
        await waitFor(() => (backlog.at(-1) ?? 0) >= 25, { timeoutMs: 3_000 });
      } finally {
        failPurge = false;
        worker.shutdown();
        await run;
        await rawRows(
          db,
          sql`delete from orchestrator_turn_dispatches where session_id = ${sessionId}::uuid returning id`,
        );
      }
    },
    testTimeoutMs,
  );

  test(
    "a person's message runs in a failed chat whose Agent Steer is held, without repeated claims",
    async () => {
      const { db } = database;
      const externalId = crypto.randomUUID();
      const subjectId = `user:${externalId}`;
      const access = await bootstrapWorkspace(db, {
        accountExternalSource: "held-steer",
        accountExternalId: externalId,
        accountName: "Held Steer",
        workspaceExternalSource: "held-steer",
        workspaceExternalId: externalId,
        workspaceName: "Held Steer",
        subjectId,
      });
      const grant = access.workspaceGrants[0]!;
      const { accountId } = grant;
      const workspaceId = grant.workspaceId!;
      const openChat = async () => {
        const { id: sessionId } = await createSession(db, {
          accountId,
          workspaceId,
          initialMessage: "Start",
          createdBy: { kind: "subject", subjectId },
          resources: [],
          metadata: {},
          model: "default-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
        });
        await initializeSessionStartAtomically(db, {
          accountId,
          workspaceId,
          sessionId,
          clientEventId: `initial:${sessionId}`,
          reasoningEffortFallback: "medium",
          createdEventPayload: {},
          goal: null,
        });
        return sessionId;
      };
      const claim = async (sessionId: string, attemptId: string) => {
        const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
          sessionId,
          workflowId: `session-${sessionId}`,
          workflowRunId: crypto.randomUUID(),
          attemptId,
          dispatchId: crypto.randomUUID(),
          trigger: { kind: "next" },
        });
        if (claimed.action === "claimed")
          await appendSessionEvents(db, workspaceId, sessionId, [
            { type: "turn.started", turnId: claimed.turn.id, payload: {} },
          ]);
        return claimed;
      };
      const finish = async (
        sessionId: string,
        attemptId: string,
        turn: { id: string; triggerEventId: string },
      ) =>
        await applySessionTurnSettlement(db, workspaceId, {
          sessionId,
          turnId: turn.id,
          triggerEventId: turn.triggerEventId,
          attemptId,
          turnStatus: "completed",
          sessionStatus: "idle",
          activeTurnId: null,
          events: [{ type: "turn.completed", payload: { output: "Done" } }],
        });
      type Transaction = Parameters<typeof submitHumanPromptInTransaction>[0];
      const transaction = async <T>(run: (tx: Transaction) => Promise<T>): Promise<T> =>
        await withWorkspaceSubjectSessionActivityRls(db, workspaceId, subjectId, (scoped) =>
          scoped.transaction((tx) => run(tx as unknown as Transaction)),
        );

      // The chat rests, an agent Steers it, and a refusal that names no update
      // fails it: the Steer is held until a person writes.
      const sessionId = await openChat();
      const firstAttempt = crypto.randomUUID();
      const first = await claim(sessionId, firstAttempt);
      if (first.action !== "claimed") throw new Error("The first message was not claimed");
      await finish(sessionId, firstAttempt, first.turn);
      const callerSessionId = await openChat();
      const callerAttempt = crypto.randomUUID();
      const caller = await claim(callerSessionId, callerAttempt);
      if (caller.action !== "claimed") throw new Error("The calling agent has no turn");
      await transaction((tx) =>
        steerAgentSessionInTransaction(tx, {
          accountId,
          workspaceId,
          targetSessionId: sessionId,
          actor: {
            type: "agent_attempt",
            sessionId: callerSessionId,
            turnId: caller.turn.id,
            attemptId: callerAttempt,
            executionGeneration: caller.turn.executionGeneration,
          },
          operationKey: crypto.randomUUID(),
          instruction: "Go on",
        }),
      );
      const workflowId = `session-${sessionId}`;
      expect(
        await failSessionWorkBeforeAttemptClaim(db, workspaceId, {
          accountId,
          sessionId,
          workflowId,
          trigger: { kind: "next" },
          error: "Agent turn admission failed before attempt claim.",
          admissionFailure: {
            disposition: "permanent",
            code: "claim_invariant",
            errorClass: "TestFailure",
          },
        }),
      ).toMatchObject({ action: "failed" });
      const { turnId } = await transaction((tx) =>
        submitHumanPromptInTransaction(tx, {
          accountId,
          workspaceId,
          sessionId,
          subjectId,
          actor: { type: "human", subjectId },
          personalConnectionDelegations: [],
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "Hello",
          resources: [],
          reasoningEffortFallback: "medium",
          source: "user",
        }),
      );

      const ran: string[] = [];
      let claims = 0;
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const worker = postgresTestWorker(database, taskQueue, {
        peekSessionWork: async (input: { includeAdmissionFence?: boolean }) =>
          // A chat that never rests would keep this loop running for good.
          claims >= 20
            ? { kind: "idle" }
            : await peekSessionWork(
                db,
                workspaceId,
                sessionId,
                input.includeAdmissionFence,
                accountId,
              ),
        markSessionIdle: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "continue" }),
        failSessionAttempt: async () => ({ action: "failed" }),
        runAgentTurn: async ({ attemptId }: { attemptId: string }) => {
          claims += 1;
          const claimed = await claim(sessionId, attemptId);
          if (claimed.action !== "claimed") return { status: "unclaimed", reason: claimed.reason };
          ran.push(claimed.turn.id);
          await finish(sessionId, attemptId, claimed.turn);
          return { status: "idle", turnId: claimed.turn.id, attemptId };
        },
      });
      const run = worker.run();
      try {
        const handle = await postgresSessionClient(db).workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [{ accountId, workspaceId, sessionId }],
        });
        await handle.result();
        // The person's message, then the Steer that waited: one claim each.
        expect(ran).toHaveLength(2);
        expect(ran[0]).toBe(turnId);
        expect(claims).toBe(2);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "one session's failed run is logged and counted but leaves the control worker ready",
    async () => {
      const taskQueue = `pg-orch-${crypto.randomUUID()}`;
      const events: string[] = [];
      const warnings: string[] = [];
      const observability = {
        incrementCounter: (input: { labels?: Record<string, string> }) =>
          void events.push(String(input.labels?.event)),
        warn: (message: string) => void warnings.push(message),
      } as unknown as OrchestratorObservability;
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async () => {
            throw ApplicationFailure.create({
              message: "this session is broken",
              type: "TestFailure",
              nonRetryable: true,
            });
          },
          runAgentTurn: async () => ({ status: "unclaimed", reason: "no-work" }),
        },
        { observability },
      );
      const run = worker.run();
      try {
        await waitFor(() => worker.coordinator!.health().ok);
        const client = postgresSessionClient(database.db);
        const sessionScope = scope();
        await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `session-${sessionScope.sessionId}`,
          args: [sessionScope],
        });
        await waitFor(() =>
          warnings.some((message) => message.includes("Postgres session run failed")),
        );
        // Readiness reflects process-wide failures only.
        expect(worker.coordinator!.health()).toMatchObject({ ok: true });
        expect(events).toContain("session_failed");
        expect(
          warnings.some(
            (message) =>
              message.includes("Postgres session run failed") &&
              message.includes(sessionScope.sessionId),
          ),
        ).toBe(true);
      } finally {
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );
});
