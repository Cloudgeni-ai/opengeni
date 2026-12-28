import { ORCHESTRATOR_TURN_ACTIVITY, ORCHESTRATOR_WAKE_DISPATCHER } from "@opengeni/core";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  bootstrapWorkspace,
  claimPendingSessionWorkflowWakes,
  createDb,
  createSession,
  enqueueSessionWorkflowWake,
  type Database,
  type DbClient,
} from "@opengeni/db";
import {
  abandonOrchestratorSessionLease,
  claimDueOrchestratorSessions,
  completeOrchestratorTurnDispatch,
  insertOrchestratorTurnDispatch,
  markOrchestratorTurnDispatchProcessed,
  pickupOrchestratorTurnDispatch,
  readOrchestratorSession,
  readOrchestratorTurnDispatch,
  releaseOrchestratorSession,
  renewOrchestratorSessionLeases,
  requestOrchestratorTurnCancel,
  sweepOrchestratorTurnDispatches,
} from "@opengeni/orchestrator/testing";
import {
  fixedTurnAdmission,
  notifyOrchestratorWakeOutbox,
  ORCHESTRATOR_STUCK_WORK_KINDS,
  PostgresSessionCoordinator,
  PostgresTurnRunner,
  recordOrchestratorCutoverMarker,
  signalOrchestratorSession,
  startOrchestratorStuckWorkChecker,
  type OrchestratorObservability,
  type OrchestratorStuckWorkCase,
  type OrchestratorStuckWorkCheckerOptions,
  type OrchestratorStuckWorkKind,
  type OrchestratorStuckWorkReport,
} from "@opengeni/orchestrator";
import { waitFor } from "@opengeni/testing/process";
import { startTestServices, type TestServices } from "@opengeni/testing/compose";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { rawRows } from "../../packages/db/src/database";
import { currentActivityContext } from "../../apps/worker/src/activities/streaming";
import { createOrchestratorWorkerRuntime } from "../../apps/worker/src/orchestrator/runtime";
import { runSessionLoop } from "../../apps/worker/src/orchestrator/session-loop";
import {
  acquireOrchestratorTestDatabase,
  orchestratorTestBackend,
  postgresSessionClient,
  postgresSessionClosed,
  postgresTestWorker,
  type OrchestratorTestDatabase,
} from "./helpers/orchestrator";

// The stuck-work checker (docs/postgres-orchestrator.md §5, "Stuck work") on
// a real PostgreSQL database: for each session, turn and wake-outbox kind, a
// genuinely stuck state (a process that stopped, a NOTIFY that never went
// out), its detection, repair, metric and log line; the normal path racing
// the repair with the work running exactly once; and healthy long work never
// flagged. Schedules, jobs and the runtime wiring are in
// apps/worker/test/orchestrator-stuck-work-postgres.test.ts.

const testTimeoutMs = 60_000;
/** Every kind's grace in these tests (production: minutes). */
const GRACE_MS = 400;
const graceMs = Object.fromEntries(
  ORCHESTRATOR_STUCK_WORK_KINDS.map((kind) => [kind, GRACE_MS]),
) as Record<OrchestratorStuckWorkKind, number>;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Scope = { accountId: string; workspaceId: string; sessionId: string };
const scope = (): Scope => ({
  accountId: crypto.randomUUID(),
  workspaceId: crypto.randomUUID(),
  sessionId: crypto.randomUUID(),
});

/** Metrics and log lines the checker emits. */
function recording() {
  const counters: Array<{ name: string; labels: Record<string, string>; amount: number }> = [];
  const gauges = new Map<string, number>();
  const lines: Array<{ level: string; message: string; attributes: Record<string, unknown> }> = [];
  const observability: OrchestratorObservability = {
    incrementCounter: ((input: {
      name: string;
      labels?: Record<string, string>;
      amount?: number;
    }) => {
      counters.push({ name: input.name, labels: input.labels ?? {}, amount: input.amount ?? 1 });
    }) as never,
    setGauge: ((input: { name: string; labels?: Record<string, string>; value: number }) => {
      gauges.set(`${input.name}${JSON.stringify(input.labels ?? {})}`, input.value);
    }) as never,
    warn: ((message: string, attributes?: Record<string, unknown>) => {
      lines.push({ level: "warn", message, attributes: attributes ?? {} });
    }) as never,
    info: ((message: string, attributes?: Record<string, unknown>) => {
      lines.push({ level: "info", message, attributes: attributes ?? {} });
    }) as never,
  };
  const repairs = (kind: OrchestratorStuckWorkKind, action: string) =>
    counters
      .filter(
        (entry) =>
          entry.name === "opengeni_orchestrator_stuck_work_total" &&
          entry.labels.kind === kind &&
          entry.labels.action === action,
      )
      .reduce((sum, entry) => sum + entry.amount, 0);
  const gauge = (name: string, labels: Record<string, string>) =>
    gauges.get(`${name}${JSON.stringify(labels)}`);
  const logged = (kind: OrchestratorStuckWorkKind, id: string) =>
    lines.filter(
      (line) =>
        line.message.includes(`kind=${kind} `) &&
        line.message.includes(id) &&
        line.attributes.op === kind &&
        line.attributes.surface === "postgres_orchestrator" &&
        typeof line.attributes.delayMs === "number",
    );
  return { observability, counters, lines, repairs, gauge, logged };
}

/** One checker for a test: driven by runNow (its timer never fires). */
function checkerFor(
  db: Database,
  options: Partial<OrchestratorStuckWorkCheckerOptions> & {
    recorder?: ReturnType<typeof recording>;
  },
) {
  const recorder = options.recorder ?? recording();
  const checker = startOrchestratorStuckWorkChecker({
    db,
    observability: recorder.observability,
    elect: false,
    checkEveryMs: 3_600_000,
    healthyBeforeExpiryMs: 0,
    graceMs,
    ...options,
  });
  return { checker, recorder };
}

const casesFor = (report: OrchestratorStuckWorkReport, id: string): OrchestratorStuckWorkCase[] =>
  report.cases.filter((entry) => Object.values(entry.ids).includes(id));

/**
 * A process whose NOTIFYs never leave (the hint statement is dropped), so the
 * work it commits waits for a poll: the lost-wake state the checker repairs.
 */
function withoutHints(db: Database): Database {
  const dialect = new PgDialect();
  return new Proxy(db, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver) as unknown;
      if (property === "execute" && typeof value === "function") {
        return (query: Parameters<Database["execute"]>[0]) => {
          const text = dialect.sqlToQuery(query as never).sql;
          if (text.includes("pg_notify(")) return Promise.resolve([]);
          return (value as (...a: unknown[]) => unknown).call(target, query);
        };
      }
      return typeof value === "function" ? (value as Function).bind(target) : value;
    },
  });
}

/** A durable-queue stand-in: each queued item is one turn; idle once empty. */
function queueActivities(queue: string[], ran: string[]) {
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
      ran.push(item);
      current = null;
      return { status: "idle", turnId: item, attemptId: input.attemptId };
    },
  };
}

/** A session claimed by `owner`, with one turn dispatched on its turn queue. */
async function sessionWithDispatch(
  db: Database,
  input: {
    taskQueue: string;
    owner: string;
    dispatchDb?: Database;
    turn?: unknown;
    leaseMs?: number;
  },
) {
  const target = {
    ...scope(),
    workflowId: `session-${crypto.randomUUID()}`,
    taskQueue: input.taskQueue,
  };
  await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
  // Other due sessions of the queue (earlier cases) go straight back.
  const claims = await claimDueOrchestratorSessions(db, {
    taskQueue: input.taskQueue,
    owner: input.owner,
    leaseMs: input.leaseMs ?? 60_000,
    limit: 100,
  });
  for (const other of claims.filter((row) => row.sessionId !== target.sessionId)) {
    await abandonOrchestratorSessionLease(db, {
      sessionId: other.sessionId,
      epoch: other.epoch,
      owner: input.owner,
    });
  }
  const claim = claims.find((row) => row.sessionId === target.sessionId);
  if (!claim) throw new Error("the session was not claimed");
  const id = crypto.randomUUID();
  const inserted = await insertOrchestratorTurnDispatch(input.dispatchDb ?? db, {
    id,
    attemptId: crypto.randomUUID(),
    sessionId: target.sessionId,
    workflowRunId: claim.runId!,
    epoch: claim.epoch,
    owner: input.owner,
    leaseMs: input.leaseMs ?? 60_000,
    taskQueue: `${input.taskQueue}-turns`,
    input: { attemptId: crypto.randomUUID(), turn: input.turn ?? { marker: id } },
  });
  if (!inserted) throw new Error("the dispatch was not inserted");
  return { target, claim, id };
}

async function settledSeq(db: Database, sessionId: string): Promise<number> {
  const [row] = await rawRows<{ seq: number }>(
    db,
    sql`select dispatch_settled_seq::float8 as seq from orchestrator_sessions where session_id = ${sessionId}::uuid`,
  );
  return Number(row?.seq ?? -1);
}

describe("Postgres orchestrator stuck-work checker", () => {
  let database: OrchestratorTestDatabase;

  beforeAll(async () => {
    database = await acquireOrchestratorTestDatabase("orchestrator-stuck-work");
  }, 120_000);

  afterAll(async () => {
    await database?.close();
  }, 60_000);

  // First, on an empty database: anything flagged here is a false positive.
  test(
    "healthy long work is never flagged: long turns, parked timers and a saturated turn queue",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-${crypto.randomUUID()}`;
      const turnQueue = `${taskQueue}-turns`;
      // A long turn under a live lease, run by a real worker whose loop parks
      // while the turn runs; a second session's turn waits behind it on a
      // turn queue of one slot (saturated, not stuck).
      let finish: () => void = () => undefined;
      const longTurn = new Promise<void>((resolve) => {
        finish = resolve;
      });
      let open = true;
      const release = () => {
        open = false;
        finish();
      };
      const started: string[] = [];
      const worker = postgresTestWorker(
        database,
        taskQueue,
        {
          peekSessionWork: async () => (open ? { kind: "runnable" } : { kind: "idle" }),
          markSessionIdle: async () => undefined,
          failSessionAttempt: async () => undefined,
          settleSessionInterruptions: async () => ({ action: "continue" }),
          runAgentTurn: async (input: { attemptId: string }) => {
            if (!open) return { status: "unclaimed", reason: "no-work" };
            started.push(input.attemptId);
            await longTurn;
            return { status: "idle", turnId: input.attemptId, attemptId: input.attemptId };
          },
        },
        {
          leaseMs: 1_000,
          renewEveryMs: 200,
          parkTurnAfterMs: 300,
          admission: fixedTurnAdmission(1),
        },
      );
      const run = worker.run();
      const client = postgresSessionClient(db);
      const first = scope();
      const second = scope();
      // Parked sessions: one until its next signal ('infinity'), one on a
      // durable timer in the future.
      const parked = [scope(), scope()];
      const { checker, recorder } = checkerFor(db, {
        sessions: { taskQueue, turnTaskQueue: turnQueue },
        healthyBeforeExpiryMs: 0,
      });
      try {
        for (const [index, target] of parked.entries()) {
          const row = {
            ...target,
            workflowId: `session-${target.sessionId}`,
            taskQueue: `${taskQueue}-parked`,
          };
          await signalOrchestratorSession(db, { ...row, kind: "queueChanged", start: true });
          const [claim] = await claimDueOrchestratorSessions(db, {
            taskQueue: row.taskQueue,
            owner: "parker",
            leaseMs: 60_000,
            limit: 1,
          });
          expect(
            await releaseOrchestratorSession(db, {
              sessionId: target.sessionId,
              epoch: claim!.epoch,
              owner: "parker",
              counters: claim!.counters,
              nextWakeAtMs: index === 0 ? Number.POSITIVE_INFINITY : Date.now() + 3_600_000,
            }),
          ).toBe(true);
        }
        await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `session-${first.sessionId}`,
          args: [first],
        });
        await waitFor(() => started.length === 1);
        await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId: `session-${second.sessionId}`,
          args: [second],
        });
        // Check repeatedly for several graces while the turn runs and the
        // second one waits for the slot.
        const reports: OrchestratorStuckWorkReport[] = [];
        for (let round = 0; round < 8; round += 1) {
          await sleep(GRACE_MS);
          reports.push(await checker.runNow());
        }
        expect(started.length).toBe(1);
        const queued = await rawRows<{ n: number }>(
          db,
          sql`select count(*)::float8 as n from orchestrator_turn_dispatches
            where task_queue = ${turnQueue} and state = 'queued'
              and queued_at < now() - ${GRACE_MS} * interval '1 millisecond'`,
        );
        expect(Number(queued[0]?.n)).toBe(1);
        for (const report of reports) expect(report.cases).toEqual([]);
        expect(recorder.lines.filter((line) => line.message.includes("stuck work"))).toEqual([]);
        expect(
          recorder.counters.filter(
            (entry) => entry.name === "opengeni_orchestrator_stuck_work_total" && entry.amount > 0,
          ),
        ).toEqual([]);
        // Every kind reports 0 stuck.
        for (const kind of ORCHESTRATOR_STUCK_WORK_KINDS.filter(
          (k) => k.startsWith("session") || k.startsWith("turn"),
        )) {
          expect(recorder.gauge("opengeni_orchestrator_stuck_work", { kind })).toBe(0);
        }
      } finally {
        release();
        await checker.close();
        worker.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "session_due_unclaimed: a due session whose wake-up was lost is hinted and runs once",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-${crypto.randomUUID()}`;
      const queue = ["one"];
      const ran: string[] = [];
      // A live coordinator whose claim poll effectively never runs: only a
      // NOTIFY makes it claim.
      const options = { claimPollMs: 3_600_000, sweepEveryMs: 3_600_000 };
      const worker = postgresTestWorker(database, taskQueue, queueActivities(queue, ran), options);
      const run = worker.run();
      const { checker, recorder } = checkerFor(db, {
        sessions: { taskQueue, turnTaskQueue: `${taskQueue}-turns` },
      });
      const other = postgresTestWorker(database, taskQueue, queueActivities(queue, ran));
      let otherRun: Promise<void> | undefined;
      try {
        await waitFor(() => worker.coordinator!.health().ok);
        const client = postgresSessionClient(db);
        const target = scope();
        const workflowId = `session-${target.sessionId}`;
        const handle = await client.workflow.start("sessionWorkflow", {
          taskQueue,
          workflowId,
          args: [target],
        });
        await handle.result();
        expect(ran).toEqual(["one"]);
        // New work and a wake whose NOTIFY never went out.
        const makeDue = async () => {
          await rawRows(
            db,
            sql`update orchestrator_sessions set next_wake_at = now(), wake_seq = wake_seq + 1
              where session_id = ${target.sessionId}::uuid returning session_id`,
          );
        };
        queue.push("two");
        await makeDue();
        await sleep(GRACE_MS * 2);
        const stuck = await readOrchestratorSession(db, target.sessionId);
        expect(stuck?.leaseOwner).toBeNull();
        expect(ran).toEqual(["one"]);
        const report = await checker.runNow();
        const [found] = casesFor(report, target.sessionId);
        expect(found).toMatchObject({ kind: "session_due_unclaimed", action: "hint" });
        expect(found!.overdueMs).toBeGreaterThanOrEqual(GRACE_MS);
        expect(recorder.repairs("session_due_unclaimed", "hint")).toBe(1);
        expect(
          recorder.gauge("opengeni_orchestrator_stuck_work", { kind: "session_due_unclaimed" }),
        ).toBe(1);
        const [line] = recorder.logged("session_due_unclaimed", target.sessionId);
        expect(line?.level).toBe("warn");
        expect(line?.message).toContain(`session=${target.sessionId}`);
        expect(line?.message).toContain("action=hint");
        expect(line?.attributes.outcome).toBe("hint");
        await waitFor(() => ran.length === 2);
        await handle.result();
        expect(ran).toEqual(["one", "two"]);
        // The repair changed what it reported: the next check finds nothing.
        expect(casesFor(await checker.runNow(), target.sessionId)).toEqual([]);

        // Race: the checker's hint, the owner's own claim and a second
        // coordinator starting (its first claim) on the same due session.
        queue.push("three");
        await makeDue();
        await sleep(GRACE_MS * 2);
        otherRun = other.run();
        await Promise.all([
          checker.runNow(),
          checker.runNow(),
          Promise.resolve(worker.coordinator!.kickClaim()),
        ]);
        await waitFor(() => ran.includes("three"));
        await handle.result();
        await sleep(1_000);
        expect(ran.filter((item) => item === "three")).toEqual(["three"]);
        expect(ran).toEqual(["one", "two", "three"]);
      } finally {
        await checker.close();
        worker.shutdown();
        other.shutdown();
        await Promise.all([run, otherRun]);
      }
    },
    testTimeoutMs,
  );

  test(
    "session_lease_expired: an expired lease nobody took over is freed after a healthy check, and its work runs once",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-${crypto.randomUUID()}`;
      const target = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      // A coordinator claims the session and dies (never renews).
      const [dead] = await claimDueOrchestratorSessions(db, {
        taskQueue,
        owner: "dead",
        leaseMs: 200,
        limit: 1,
      });
      expect(dead?.sessionId).toBe(target.sessionId);
      await sleep(200 + GRACE_MS * 2);
      const { checker, recorder } = checkerFor(db, {
        sessions: { taskQueue, turnTaskQueue: `${taskQueue}-turns` },
      });
      const queue = ["a", "b"];
      const ran: string[] = [];
      let worker: ReturnType<typeof postgresTestWorker> | undefined;
      let run: Promise<void> | undefined;
      try {
        // The first check has no healthy history yet (invariant 5): it reports
        // and waits.
        const first = casesFor(await checker.runNow(), target.sessionId);
        expect(first).toMatchObject([
          { kind: "session_lease_expired", action: "none", reason: "awaiting_health" },
        ]);
        expect((await readOrchestratorSession(db, target.sessionId))?.leaseOwner).toBe("dead");
        const second = casesFor(await checker.runNow(), target.sessionId);
        expect(second).toMatchObject([{ kind: "session_lease_expired", action: "release" }]);
        expect(second[0]!.ids.owner).toBe("dead");
        expect(second[0]!.ids.epoch).toBe(String(dead!.epoch));
        const freed = await readOrchestratorSession(db, target.sessionId);
        expect(freed?.leaseOwner).toBeNull();
        expect(freed!.nextWakeAtMs!).toBeLessThanOrEqual(freed!.nowMs);
        expect(freed!.epoch).toBe(dead!.epoch);
        // The old owner is fenced out.
        expect(
          (
            await renewOrchestratorSessionLeases(db, {
              owner: "dead",
              leaseMs: 30_000,
              sessions: [{ sessionId: target.sessionId, epoch: dead!.epoch }],
            })
          ).renewed,
        ).toEqual([]);
        expect(recorder.repairs("session_lease_expired", "release")).toBe(1);
        expect(recorder.repairs("session_lease_expired", "none")).toBe(1);
        expect(recorder.logged("session_lease_expired", target.sessionId).length).toBe(2);

        // Race: another session left by a dead owner; a starting coordinator
        // (its claim poll and takeover scan) and three checks at once.
        const raced = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
        await signalOrchestratorSession(db, { ...raced, kind: "queueChanged", start: true });
        // (It takes the first session again too: both are stuck once more.)
        const deadToo = await claimDueOrchestratorSessions(db, {
          taskQueue,
          owner: "dead",
          leaseMs: 200,
          limit: 10,
        });
        expect(deadToo.map((row) => row.sessionId)).toContain(raced.sessionId);
        await sleep(200 + GRACE_MS * 2);
        worker = postgresTestWorker(database, taskQueue, queueActivities(queue, ran), {
          leaseMs: 300,
          renewEveryMs: 100,
          claimPollMs: 50,
          sweepEveryMs: 50,
        });
        run = worker.run();
        await Promise.all([checker.runNow(), checker.runNow(), checker.runNow()]);
        await waitFor(
          async () =>
            (await postgresSessionClosed(db, target.workflowId)) &&
            (await postgresSessionClosed(db, raced.workflowId)),
        );
        await sleep(1_000);
        // Two sessions, two items, each run once.
        expect([...ran].sort()).toEqual(["a", "b"]);
      } finally {
        await checker.close();
        worker?.shutdown();
        await run;
      }
    },
    testTimeoutMs,
  );

  test(
    "turn_lease_expired: a running turn whose worker died is declared lost once, and a late completion is refused",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-${crypto.randomUUID()}`;
      const turnQueue = `${taskQueue}-turns`;
      const { checker, recorder } = checkerFor(db, {
        sessions: { taskQueue, turnTaskQueue: turnQueue },
      });
      try {
        await checker.runNow();
        // The loop parks while the turn runs; the turn worker dies; no
        // control worker sweeps.
        const seed = async () => {
          const { target, claim, id } = await sessionWithDispatch(db, { taskQueue, owner: "c" });
          const picked = await pickupOrchestratorTurnDispatch(db, {
            taskQueue: turnQueue,
            owner: "w",
            leaseMs: 200,
          });
          expect(picked?.id).toBe(id);
          expect(
            await releaseOrchestratorSession(db, {
              sessionId: target.sessionId,
              epoch: claim.epoch,
              owner: "c",
              counters: claim.counters,
              nextWakeAtMs: Number.POSITIVE_INFINITY,
            }),
          ).toBe(true);
          await sleep(200 + GRACE_MS * 2);
          return { target, id, seq: await settledSeq(db, target.sessionId) };
        };
        const stuck = await seed();
        expect((await readOrchestratorTurnDispatch(db, stuck.id))?.state).toBe("running");
        const report = await checker.runNow();
        expect(casesFor(report, stuck.id)).toMatchObject([
          { kind: "turn_lease_expired", action: "mark_lost" },
        ]);
        expect((await readOrchestratorTurnDispatch(db, stuck.id))?.state).toBe("lost");
        const woken = await readOrchestratorSession(db, stuck.target.sessionId);
        expect(woken!.nextWakeAtMs!).toBeLessThanOrEqual(woken!.nowMs);
        expect(await settledSeq(db, stuck.target.sessionId)).toBe(stuck.seq + 1);
        // The dead worker coming back cannot settle it again.
        expect(
          await completeOrchestratorTurnDispatch(db, {
            id: stuck.id,
            sessionId: stuck.target.sessionId,
            owner: "w",
            state: "completed",
            result: { late: true },
          }),
        ).toBeNull();
        expect(recorder.repairs("turn_lease_expired", "mark_lost")).toBe(1);
        const reportedLost = () =>
          recorder.counters
            .filter(
              (entry) =>
                entry.name === "opengeni_orchestrator_events_total" &&
                entry.labels.event === "lost_dispatch",
            )
            .reduce((sum, entry) => sum + entry.amount, 0);
        expect(reportedLost()).toBe(1);
        expect(recorder.logged("turn_lease_expired", stuck.id)[0]?.message).toContain("owner=w");

        // Race: the sweeper, two checks and the late worker's completion.
        const raced = await seed();
        const [sweep, , , late] = await Promise.all([
          sweepOrchestratorTurnDispatches(db, { retentionMs: 3_600_000, purgeLimit: 10 }),
          checker.runNow(),
          checker.runNow(),
          completeOrchestratorTurnDispatch(db, {
            id: raced.id,
            sessionId: raced.target.sessionId,
            owner: "w",
            state: "completed",
            result: { late: true },
          }),
        ]);
        const final = await readOrchestratorTurnDispatch(db, raced.id);
        expect(["lost", "completed"]).toContain(final!.state);
        // Settled exactly once, by exactly one path.
        expect(await settledSeq(db, raced.target.sessionId)).toBe(raced.seq + 1);
        const settlements =
          (sweep.lost.includes(raced.id) ? 1 : 0) +
          (late ? 1 : 0) +
          recorder.repairs("turn_lease_expired", "mark_lost") -
          1;
        expect(settlements).toBe(1);
        expect(reportedLost()).toBe(recorder.repairs("turn_lease_expired", "mark_lost"));
      } finally {
        await checker.close();
      }
    },
    testTimeoutMs,
  );

  test(
    "turn_outcome_unwoken: a settled turn whose parked session never woke is woken, and its outcome is processed once",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-${crypto.randomUUID()}`;
      const turnQueue = `${taskQueue}-turns`;
      const { checker, recorder } = checkerFor(db, {
        sessions: { taskQueue, turnTaskQueue: turnQueue },
      });
      try {
        const seed = async () => {
          const { target, claim, id } = await sessionWithDispatch(db, { taskQueue, owner: "c" });
          await pickupOrchestratorTurnDispatch(db, {
            taskQueue: turnQueue,
            owner: "w",
            leaseMs: 60_000,
          });
          expect(
            await releaseOrchestratorSession(db, {
              sessionId: target.sessionId,
              epoch: claim.epoch,
              owner: "c",
              counters: claim.counters,
              nextWakeAtMs: Number.POSITIVE_INFINITY,
            }),
          ).toBe(true);
          expect(
            await completeOrchestratorTurnDispatch(db, {
              id,
              sessionId: target.sessionId,
              owner: "w",
              state: "completed",
              result: { done: true },
            }),
          ).not.toBeNull();
          // The settle wake is lost (the session parks again unwoken).
          await rawRows(
            db,
            sql`update orchestrator_sessions set next_wake_at = 'infinity'
              where session_id = ${target.sessionId}::uuid returning session_id`,
          );
          await sleep(GRACE_MS * 2);
          return { target, id };
        };
        const stuck = await seed();
        const report = await checker.runNow();
        expect(casesFor(report, stuck.id)).toMatchObject([
          { kind: "turn_outcome_unwoken", action: "wake" },
        ]);
        const woken = await readOrchestratorSession(db, stuck.target.sessionId);
        expect(woken!.nextWakeAtMs!).toBeLessThanOrEqual(woken!.nowMs);
        expect(recorder.repairs("turn_outcome_unwoken", "wake")).toBe(1);
        expect(recorder.logged("turn_outcome_unwoken", stuck.id)[0]?.message).toContain(
          `dispatch=${stuck.id}`,
        );
        // A second check changes nothing while the session is due.
        expect(casesFor(await checker.runNow(), stuck.id)).toEqual([]);

        // Race: the checker's wake, a signal (the normal wake) and two
        // coordinators claiming. One claim wins; the outcome is processed once.
        const raced = await seed();
        const claims = await Promise.all([
          checker.runNow().then(() => []),
          signalOrchestratorSession(db, {
            ...raced.target,
            kind: "queueChanged",
            start: false,
          }).then(() => []),
          claimDueOrchestratorSessions(db, { taskQueue, owner: "x", leaseMs: 60_000, limit: 10 }),
          claimDueOrchestratorSessions(db, { taskQueue, owner: "y", leaseMs: 60_000, limit: 10 }),
        ]);
        const late = [
          ...(await claimDueOrchestratorSessions(db, {
            taskQueue,
            owner: "x",
            leaseMs: 60_000,
            limit: 10,
          })),
          ...(await claimDueOrchestratorSessions(db, {
            taskQueue,
            owner: "y",
            leaseMs: 60_000,
            limit: 10,
          })),
        ];
        const won = [...claims.flat(), ...late].filter(
          (row) => (row as { sessionId: string }).sessionId === raced.target.sessionId,
        ) as Array<{ sessionId: string; epoch: number; leaseOwner: string | null }>;
        expect(won.length).toBe(1);
        const processed = await Promise.all(
          ["x", "y"].map((owner) =>
            markOrchestratorTurnDispatchProcessed(
              db,
              { id: raced.id, sessionId: raced.target.sessionId },
              { epoch: won[0]!.epoch, owner },
            ),
          ),
        );
        expect(processed.filter(Boolean).length).toBe(1);
      } finally {
        await checker.close();
      }
    },
    testTimeoutMs,
  );

  test(
    "turn_queued_unpicked: a queued turn whose pickup hint was lost is hinted and runs once",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-${crypto.randomUUID()}`;
      const turnQueue = `${taskQueue}-turns`;
      const executed: string[] = [];
      const activities = {
        runAgentTurn: async (turn: { marker: string }) => {
          executed.push(turn.marker);
          return { status: "idle" };
        },
      };
      // A live turn worker whose poll effectively never runs: only a NOTIFY
      // makes it pick up.
      const notifications = database.notifications();
      const runner = new PostgresTurnRunner({
        turn: ORCHESTRATOR_TURN_ACTIVITY,
        db,
        taskQueue: turnQueue,
        activities,
        admission: fixedTurnAdmission(4),
        notifications,
        pollMs: 3_600_000,
        renewEveryMs: 500,
        leaseMs: 5_000,
        hintPickupJitterMs: 0,
      });
      const other = new PostgresTurnRunner({
        turn: ORCHESTRATOR_TURN_ACTIVITY,
        db,
        taskQueue: turnQueue,
        activities,
        admission: fixedTurnAdmission(4),
        notifications: database.notifications(),
        pollMs: 100,
        renewEveryMs: 500,
        leaseMs: 5_000,
        hintPickupJitterMs: 0,
      });
      const { checker, recorder } = checkerFor(db, {
        sessions: { taskQueue, turnTaskQueue: turnQueue },
      });
      try {
        runner.start();
        // The runner reads its queue when its LISTEN connection comes up, so
        // the turn below is queued only after that.
        await waitFor(() => notifications.connected());
        await sleep(300);
        const silent = withoutHints(db);
        const stuck = await sessionWithDispatch(db, { taskQueue, owner: "c", dispatchDb: silent });
        await sleep(GRACE_MS * 2);
        expect((await readOrchestratorTurnDispatch(db, stuck.id))?.state).toBe("queued");
        expect(executed).toEqual([]);
        const report = await checker.runNow();
        expect(casesFor(report, stuck.id)).toMatchObject([
          { kind: "turn_queued_unpicked", action: "hint" },
        ]);
        expect(recorder.repairs("turn_queued_unpicked", "hint")).toBe(1);
        expect(recorder.logged("turn_queued_unpicked", stuck.id).length).toBe(1);
        await waitFor(() => executed.includes(stuck.id));

        // Race: the hint, the runner's own pickup and a second runner starting.
        const raced = await sessionWithDispatch(db, { taskQueue, owner: "c", dispatchDb: silent });
        await sleep(GRACE_MS * 2);
        other.start();
        await Promise.all([checker.runNow(), Promise.resolve(runner.kick()), checker.runNow()]);
        await waitFor(() => executed.includes(raced.id));
        await sleep(1_000);
        expect(executed.filter((marker) => marker === raced.id)).toEqual([raced.id]);
        expect(executed.filter((marker) => marker === stuck.id)).toEqual([stuck.id]);
      } finally {
        await checker.close();
        await Promise.all([runner.shutdown(), other.shutdown()]);
      }
    },
    testTimeoutMs,
  );

  test(
    "turn_queued_unpicked: a turn queued behind a running turn whose lease renewal is late is saturation, not stuck",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-lapse-${crypto.randomUUID()}`;
      const turnQueue = `${taskQueue}-turns`;
      const running = scope();
      const waiting = scope();
      const runningId = crypto.randomUUID();
      const queuedId = crypto.randomUUID();
      for (const target of [running, waiting]) {
        await rawRows(
          db,
          sql`insert into orchestrator_sessions (session_id, account_id, workspace_id, workflow_id,
                task_queue, backend, next_wake_at)
              values (${target.sessionId}, ${target.accountId}, ${target.workspaceId},
                ${`session-${target.sessionId}`}, ${taskQueue}, 'postgres', 'infinity')
              returning 1`,
        );
      }
      // The running turn's renewal is 300 ms late (a slow database, a GC
      // pause); the other turn waits for its slot.
      await rawRows(
        db,
        sql`insert into orchestrator_turn_dispatches (id, attempt_id, session_id, account_id,
              workspace_id, workflow_id, workflow_run_id, coordinator_epoch, task_queue, input,
              state, worker_lease_owner, worker_lease_expires_at, started_at, queued_at)
            values
              (${runningId}, gen_random_uuid(), ${running.sessionId}, ${running.accountId},
                ${running.workspaceId}, ${`session-${running.sessionId}`}, 'pg:lapse', 1,
                ${turnQueue}, '{}'::jsonb, 'running', 'worker',
                now() - interval '300 milliseconds', now() - interval '5 seconds',
                now() - interval '5 seconds'),
              (${queuedId}, gen_random_uuid(), ${waiting.sessionId}, ${waiting.accountId},
                ${waiting.workspaceId}, ${`session-${waiting.sessionId}`}, 'pg:lapse', 1,
                ${turnQueue}, '{}'::jsonb, 'queued', null, null, null,
                now() - interval '2 seconds')
            returning 1`,
      );
      const { checker } = checkerFor(db, {
        sessions: { taskQueue, turnTaskQueue: turnQueue },
        graceMs: { ...graceMs, turn_lease_expired: 60_000 },
      });
      try {
        const late = await checker.runNow();
        expect(casesFor(late, queuedId)).toEqual([]);
        expect(casesFor(late, runningId)).toEqual([]);
        // Past turn_lease_expired's grace the running turn is lost, and the
        // turn behind it is flagged too.
        await rawRows(
          db,
          sql`update orchestrator_turn_dispatches
              set worker_lease_expires_at = now() - interval '2 minutes'
              where id = ${runningId} returning 1`,
        );
        const lost = await checker.runNow();
        expect(casesFor(lost, runningId).map((entry) => entry.kind)).toEqual([
          "turn_lease_expired",
        ]);
        expect(casesFor(lost, queuedId).map((entry) => entry.kind)).toEqual([
          "turn_queued_unpicked",
        ]);
      } finally {
        await checker.close();
        await rawRows(
          db,
          sql`delete from orchestrator_turn_dispatches where task_queue = ${turnQueue} returning 1`,
        );
        await rawRows(
          db,
          sql`delete from orchestrator_sessions where task_queue = ${taskQueue} returning 1`,
        );
      }
    },
    testTimeoutMs,
  );

  test(
    "turn_cancel_unacknowledged: a cancellation whose NOTIFY was lost is re-sent, and the turn stops once",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-${crypto.randomUUID()}`;
      const turnQueue = `${taskQueue}-turns`;
      const executed: string[] = [];
      const notifications = database.notifications();
      // A live runner that renews only rarely (it would read the flag at its
      // next renewal), so only the cancel NOTIFY stops the turn promptly.
      const runner = new PostgresTurnRunner({
        turn: ORCHESTRATOR_TURN_ACTIVITY,
        db,
        taskQueue: turnQueue,
        activities: {
          runAgentTurn: async (turn: { marker: string }) => {
            executed.push(turn.marker);
            const signal = currentActivityContext()?.cancellationSignal;
            await new Promise<void>((resolve) => {
              if (signal?.aborted) return resolve();
              signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            throw signal?.reason ?? new Error("cancelled");
          },
        },
        admission: fixedTurnAdmission(4),
        notifications,
        pollMs: 100,
        renewEveryMs: 1_000_000,
        leaseMs: 3_600_000,
        hintPickupJitterMs: 0,
      });
      const { checker, recorder } = checkerFor(db, {
        sessions: { taskQueue, turnTaskQueue: turnQueue },
      });
      try {
        runner.start();
        // The runner also reads the flag when its LISTEN connection comes up,
        // which on a slow machine could be after the first turn's cancellation.
        await waitFor(() => notifications.connected());
        const seed = async () => {
          const seeded = await sessionWithDispatch(db, { taskQueue, owner: "c" });
          await waitFor(() => executed.includes(seeded.id));
          // TRY_CANCEL committed, its NOTIFY lost.
          await rawRows(
            db,
            sql`update orchestrator_turn_dispatches set cancel_requested_at = now(),
              outcome_processed_at = now() where id = ${seeded.id}::uuid returning id`,
          );
          await sleep(GRACE_MS * 2);
          return seeded;
        };
        const stuck = await seed();
        expect((await readOrchestratorTurnDispatch(db, stuck.id))?.state).toBe("running");
        const report = await checker.runNow();
        expect(casesFor(report, stuck.id)).toMatchObject([
          { kind: "turn_cancel_unacknowledged", action: "hint" },
        ]);
        expect(recorder.repairs("turn_cancel_unacknowledged", "hint")).toBe(1);
        expect(recorder.logged("turn_cancel_unacknowledged", stuck.id).length).toBe(1);
        await waitFor(
          async () => (await readOrchestratorTurnDispatch(db, stuck.id))?.state === "cancelled",
        );

        // Race: the re-sent cancel and the loop's own TRY_CANCEL.
        const raced = await seed();
        await Promise.all([
          checker.runNow(),
          requestOrchestratorTurnCancel(db, raced.id),
          checker.runNow(),
        ]);
        await waitFor(
          async () => (await readOrchestratorTurnDispatch(db, raced.id))?.state === "cancelled",
        );
        expect(executed.filter((marker) => marker === raced.id)).toEqual([raced.id]);
        expect(executed.filter((marker) => marker === stuck.id)).toEqual([stuck.id]);
      } finally {
        await checker.close();
        await runner.shutdown();
      }
    },
    testTimeoutMs,
  );

  test(
    "wake_outbox_stalled: an outbox that stays due while the pump makes no pass is pumped, each revision claimed once",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-${crypto.randomUUID()}`;
      const claimed: string[] = [];
      // A coordinator whose outbox poll effectively never runs: only the
      // outbox NOTIFY makes it pump.
      const coordinator = new PostgresSessionCoordinator({
        db,
        workflow: runSessionLoop,
        taskQueue,
        activities: {
          dispatchSessionWorkflowWakes: async () => {
            for (const wake of await claimPendingSessionWorkflowWakes(db, 100)) {
              claimed.push(`${wake.sessionId}:${wake.wakeRevision}`);
            }
            return { delivered: claimed.length };
          },
        },
        notifications: database.notifications(),
        wakeOutbox: ORCHESTRATOR_WAKE_DISPATCHER,
        wakeOutboxPollMs: 3_600_000,
        claimPollMs: 3_600_000,
      });
      const { checker, recorder } = checkerFor(db, {
        sessions: { taskQueue, turnTaskQueue: `${taskQueue}-turns`, coordinator },
      });
      try {
        coordinator.start();
        await waitFor(() => coordinator.health().ok);
        const id = crypto.randomUUID();
        const context = await bootstrapWorkspace(db, {
          accountExternalSource: "test:orchestrator-stuck",
          accountExternalId: `account:${id}`,
          accountName: "Stuck account",
          workspaceExternalSource: "test:orchestrator-stuck",
          workspaceExternalId: `workspace:${id}`,
          workspaceName: "Stuck workspace",
          subjectId: `test:orchestrator-stuck:${id}`,
          subjectLabel: "Stuck",
        });
        const grant = context.workspaceGrants[0]!;
        const session = await createSession(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          initialMessage: "wake me",
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
        } as never);
        // Drain whatever creating the session enqueued, then enqueue a wake
        // whose NOTIFY never goes out (the API sends it after the commit).
        await claimPendingSessionWorkflowWakes(db, 100);
        const enqueue = () =>
          enqueueSessionWorkflowWake(db, {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId,
            sessionId: session.id,
            temporalWorkflowId: `session-${session.id}`,
            reason: "stuck-work test",
          });
        const first = await enqueue();
        // Due at one check, still due at the next with no pass in between.
        const outbox = (report: OrchestratorStuckWorkReport) =>
          report.cases.filter((entry) => entry.kind === "wake_outbox_stalled");
        expect(outbox(await checker.runNow())).toEqual([]);
        await sleep(GRACE_MS);
        const report = await checker.runNow();
        expect(outbox(report)).toMatchObject([{ kind: "wake_outbox_stalled", action: "notify" }]);
        expect(recorder.repairs("wake_outbox_stalled", "notify")).toBe(1);
        expect(
          recorder.lines.some((line) => line.message.includes("kind=wake_outbox_stalled")),
        ).toBe(true);
        await waitFor(() => claimed.includes(`${session.id}:${first}`));
        expect(coordinator.wakeOutboxPumpState().lastSucceededAtMs).not.toBeNull();
        // A pump that passes is not stalled.
        expect(outbox(await checker.runNow())).toEqual([]);

        // Race: the checker's NOTIFY and the API's own NOTIFY for a new revision.
        const second = await enqueue();
        await checker.runNow();
        await sleep(GRACE_MS);
        await Promise.all([checker.runNow(), notifyOrchestratorWakeOutbox(db), checker.runNow()]);
        await waitFor(() => claimed.includes(`${session.id}:${second}`));
        await sleep(500);
        expect(claimed.filter((entry) => entry === `${session.id}:${second}`).length).toBe(1);
        expect(claimed.filter((entry) => entry === `${session.id}:${first}`).length).toBe(1);
      } finally {
        await checker.close();
        await coordinator.shutdown();
      }
    },
    testTimeoutMs,
  );

  test(
    "Temporal-owned sessions are never flagged or touched, and a process with no Postgres engine part checks nothing",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-${crypto.randomUUID()}`;
      const due = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      const leased = { ...scope(), workflowId: `session-${crypto.randomUUID()}`, taskQueue };
      for (const target of [due, leased]) {
        await signalOrchestratorSession(db, { ...target, kind: "queueChanged", start: true });
      }
      await claimDueOrchestratorSessions(db, { taskQueue, owner: "t", leaseMs: 100, limit: 1 });
      // Both rows now belong to Temporal (a rollback flip).
      await rawRows(
        db,
        sql`update orchestrator_sessions set backend = 'temporal'
          where session_id in (${due.sessionId}::uuid, ${leased.sessionId}::uuid) returning session_id`,
      );
      const before = await rawRows<Record<string, unknown>>(
        db,
        sql`select * from orchestrator_sessions where task_queue = ${taskQueue} order by session_id`,
      );
      await sleep(100 + GRACE_MS * 2);
      const { checker } = checkerFor(db, {
        sessions: { taskQueue, turnTaskQueue: `${taskQueue}-turns` },
      });
      const empty = checkerFor(db, {});
      try {
        await checker.runNow();
        const report = await checker.runNow();
        expect(casesFor(report, due.sessionId)).toEqual([]);
        expect(casesFor(report, leased.sessionId)).toEqual([]);
        expect(
          await rawRows<Record<string, unknown>>(
            db,
            sql`select * from orchestrator_sessions where task_queue = ${taskQueue} order by session_id`,
          ),
        ).toEqual(before);
        // A checker given no part of the engine runs no statement at all.
        const nothing = await empty.checker.runNow();
        expect(nothing.statements).toBe(0);
        expect(nothing.cases).toEqual([]);
      } finally {
        await checker.close();
        await empty.checker.close();
      }
    },
    testTimeoutMs,
  );

  test(
    "control workers elect one checker per slot; the others report nothing for it",
    async () => {
      const db = database.db;
      const taskQueue = `pg-stuck-${crypto.randomUUID()}`;
      const sessions = { taskQueue, turnTaskQueue: `${taskQueue}-turns` };
      // Only runNow checks: the checkers' own timers could take the slot first.
      const options = {
        elect: true,
        timer: false,
        checkEveryMs: 2_000,
        electionHoldMs: 1_500,
        sessions,
      };
      const a = checkerFor(db, options);
      const b = checkerFor(db, options);
      try {
        // Start inside a slot's first 200 ms so both run within its hold.
        while (Date.now() % 2_000 > 200) await sleep(20);
        const reports = await Promise.all([a.checker.runNow(), b.checker.runNow()]);
        expect(reports.filter((report) => report.elected).length).toBe(1);
        const loser = reports.find((report) => !report.elected)!;
        expect(loser.cases).toEqual([]);
        // The winner held the slot past its own check.
        const winner = reports.find((report) => report.elected)!;
        expect(winner.statements).toBeGreaterThan(loser.statements);
      } finally {
        await a.checker.close();
        await b.checker.close();
      }
    },
    testTimeoutMs,
  );

  test("cost: one check on a loaded database is a handful of indexed statements", async () => {
    const db = database.db;
    const taskQueue = `pg-stuck-cost-${crypto.randomUUID()}`;
    const turnQueue = `${taskQueue}-turns`;
    // 20,000 parked sessions, 500 live loops, 500 running turns with live
    // leases, 20,000 processed dispatches: the shape of a busy deployment.
    await rawRows(
      db,
      sql`insert into orchestrator_sessions (session_id, account_id, workspace_id, workflow_id,
            task_queue, backend, next_wake_at, lease_owner, lease_expires_at)
          select gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'session-cost-' || g,
            ${taskQueue}, 'postgres',
            case when g % 40 = 0 then null else 'infinity'::timestamptz end,
            case when g % 40 = 0 then 'live' else null end,
            case when g % 40 = 0 then now() + interval '1 hour' else null end
          from generate_series(1, 20000) g returning 1`,
    );
    await rawRows(
      db,
      sql`insert into orchestrator_turn_dispatches (id, attempt_id, session_id, account_id, workspace_id,
            workflow_id, workflow_run_id, coordinator_epoch, task_queue, input, state,
            worker_lease_owner, worker_lease_expires_at, started_at, finished_at,
            outcome_processed_at)
          select gen_random_uuid(), gen_random_uuid(), s.session_id, s.account_id, s.workspace_id, s.workflow_id,
            'pg:cost', 1, ${turnQueue}, '{}'::jsonb,
            case when row_number() over () <= 500 then 'running' else 'completed' end,
            case when row_number() over () <= 500 then 'worker' else null end,
            case when row_number() over () <= 500 then now() + interval '1 hour' else null end,
            now(), case when row_number() over () <= 500 then null else now() end,
            case when row_number() over () <= 500 then null else now() end
          from orchestrator_sessions s where s.task_queue = ${taskQueue}
          returning 1`,
    );
    await database.analyze("orchestrator_sessions", "orchestrator_turn_dispatches");
    const { checker } = checkerFor(db, {
      sessions: { taskQueue, turnTaskQueue: turnQueue },
      graceMs: undefined,
    });
    try {
      await checker.runNow();
      const runs: OrchestratorStuckWorkReport[] = [];
      for (let index = 0; index < 5; index += 1) runs.push(await checker.runNow());
      for (const report of runs) expect(report.cases).toEqual([]);
      const durations = runs.map((report) => report.durationMs).sort((x, y) => x - y);
      const statements = runs[0]!.statements;
      // Every detection statement uses an index and reads no healthy row.
      const plans: string[] = [];
      for (const query of [
        sql`explain (analyze, buffers, format text) select session_id from orchestrator_sessions
            where backend = 'postgres' and task_queue = ${taskQueue} and lease_owner is null
              and next_wake_at is not null and next_wake_at <= now() - interval '2 minutes'
            order by next_wake_at limit 100`,
        sql`explain (analyze, buffers, format text) select session_id from orchestrator_sessions
            where backend = 'postgres' and task_queue = ${taskQueue} and lease_owner is not null
              and lease_expires_at < now() - interval '2 minutes' order by lease_expires_at limit 100`,
        sql`explain (analyze, buffers, format text) select id from orchestrator_turn_dispatches
            where state = 'running' and worker_lease_expires_at < now() - interval '2 minutes'
            order by worker_lease_expires_at limit 100`,
      ]) {
        const rows = await rawRows<{ "QUERY PLAN": string }>(db, query);
        plans.push(rows.map((row) => row["QUERY PLAN"]).join("\n"));
      }
      console.info(
        `stuck-work check cost: ${statements} statements, median ${durations[2]!.toFixed(1)} ms, max ${durations[4]!.toFixed(1)} ms\n${plans.join("\n---\n")}`,
      );
      expect(statements).toBeLessThanOrEqual(8);
      for (const plan of plans) expect(plan).not.toContain("Seq Scan");
      expect(durations[2]!).toBeLessThan(250);
    } finally {
      await checker.close();
      await rawRows(
        db,
        sql`delete from orchestrator_turn_dispatches where task_queue = ${turnQueue} returning 1`,
      );
      await rawRows(
        db,
        sql`delete from orchestrator_sessions where task_queue = ${taskQueue} returning 1`,
      );
    }
  }, 120_000);
});

// With a real Temporal: the default engine runs no checker at all, and a
// default control worker starts its checker in place when the marker appears
// (the Postgres engine activates without a restart), checking only
// Postgres-owned work. The informational OPENGENI_ORCHESTRATOR=postgres shard
// runs without Temporal, so this suite skips there.
const temporalSuite = orchestratorTestBackend() === "postgres" ? describe.skip : describe;
const TEMPORAL_SCHEMA = "og_stuck_temporal";

temporalSuite("the stuck-work checker with Temporal, the default engine", () => {
  let services: TestServices | null = null;
  let shared: RestrictedRuntimeTestDatabase | null = null;
  let client: DbClient | null = null;

  beforeAll(async () => {
    // OPENGENI_TEST_TEMPORAL_HOST reuses a running Temporal (local runs).
    const external = process.env.OPENGENI_TEST_TEMPORAL_HOST?.trim();
    services = external
      ? ({ temporalHost: external, down: async () => undefined } as TestServices)
      : await startTestServices({ temporal: true });
    shared = await acquireRestrictedRuntimeTestDatabase(
      "orchestrator-stuck-temporal",
      TEMPORAL_SCHEMA,
    );
    if (!shared) throw new Error("these tests need a real PostgreSQL database");
    client = createDb(shared.appUrl, { max: 8, searchPath: TEMPORAL_SCHEMA });
  }, 300_000);

  afterAll(async () => {
    await client?.close();
    await shared?.release();
    await services?.down();
  }, 120_000);

  test("a default control worker checks nothing; when the marker appears it checks Postgres-owned work only", async () => {
    const db = client!.db;
    const admin = shared!.admin;
    await admin.unsafe(`delete from ${TEMPORAL_SCHEMA}.orchestrator_cutover_marker`);
    const settings = testSettings({
      dbSchema: TEMPORAL_SCHEMA,
      orchestrator: "temporal",
      orchestratorDrain: "auto",
      temporalHost: services!.temporalHost,
    });
    // Temporal-owned rows that would be stuck by the Postgres engine's
    // rules: due an hour ago, and a lease that expired an hour ago.
    const temporalOwned = [crypto.randomUUID(), crypto.randomUUID()];
    for (const [index, sessionId] of temporalOwned.entries()) {
      await admin.unsafe(
        `insert into ${TEMPORAL_SCHEMA}.orchestrator_sessions (session_id, account_id, workspace_id,
             workflow_id, task_queue, backend, next_wake_at, lease_owner, lease_expires_at)
           values ($1, gen_random_uuid(), gen_random_uuid(), $2, $3, 'temporal',
             now() - interval '1 hour', $4, $5)`,
        [
          sessionId,
          `session-${sessionId}`,
          settings.temporalTaskQueue,
          index === 0 ? null : "gone",
          index === 0 ? null : new Date(Date.now() - 3_600_000),
        ],
      );
    }
    const recorder = recording();
    const runtime = await createOrchestratorWorkerRuntime({
      role: "control",
      settings,
      db,
      markerRecheckMs: 100,
      observability: recorder.observability as never,
    });
    expect(runtime!.worker.dormant).toBe(true);
    const target = runtime!.worker.runTarget({ activities: {} });
    const running = target.run();
    const checkerSeries = () =>
      recorder.counters.filter((entry) => entry.name === "opengeni_orchestrator_stuck_work_total");
    const lastCheck = () =>
      recorder.gauge("opengeni_orchestrator_stuck_check_last_success_timestamp_seconds", {
        scope: `sessions:${settings.temporalTaskQueue}`,
      });
    try {
      // Temporal only: no checker started (its counters start at 0 when it does).
      await sleep(1_500);
      expect(checkerSeries()).toEqual([]);
      expect(recorder.lines.filter((line) => line.message.includes("stuck work"))).toEqual([]);

      // The marker appears: the Postgres engine starts in place, and with
      // it the checker for this control queue's sessions and turns.
      await recordOrchestratorCutoverMarker(db);
      await waitFor(() => runtime!.engines.postgres, { timeoutMs: 10_000 });
      await waitFor(() => checkerSeries().length > 0, { timeoutMs: 10_000 });
      expect(new Set(checkerSeries().map((entry) => entry.labels.kind))).toEqual(
        new Set([
          "session_due_unclaimed",
          "session_lease_expired",
          "turn_lease_expired",
          "turn_outcome_unwoken",
          "turn_queued_unpicked",
          "turn_cancel_unacknowledged",
          "wake_outbox_stalled",
        ]),
      );
      // Its first check, at the next wall-clock slot, never flags or
      // touches Temporal-owned work.
      await waitFor(() => lastCheck() !== undefined, { timeoutMs: 75_000 });
      for (const sessionId of temporalOwned) {
        expect(recorder.lines.filter((line) => line.message.includes(sessionId))).toEqual([]);
      }
      expect(checkerSeries().every((entry) => entry.amount === 0)).toBe(true);
    } finally {
      target.shutdown();
      await running;
      await runtime!.close();
    }
  }, 150_000);
});
