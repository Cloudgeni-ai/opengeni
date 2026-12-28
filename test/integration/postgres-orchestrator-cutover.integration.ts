import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client, Connection } from "@temporalio/client";
import { NativeConnection, Worker } from "@temporalio/worker";
import {
  createOrchestratorSessionRouter,
  createOrchestratorWorkspaceRouting,
  listOrchestratorWorkspaceEngines,
  type OrchestratorSessionIdentity,
} from "@opengeni/orchestrator";
import { requestOrchestratorWorkspaceEngine } from "@opengeni/orchestrator/operator";
import {
  asOrchestratorMigrationSweeper,
  forgetSettledOrchestratorWorkspaces,
  reachOrchestratorWorkspaceMoveSwitch,
  readOrchestratorSession,
  type OrchestratorBackend,
  type OrchestratorMigrationSweepCursor,
} from "@opengeni/orchestrator/testing";
import { bootstrapWorkspace, createSession } from "@opengeni/db";
import { startTestServices, type TestServices } from "@opengeni/testing/compose";
import { waitFor } from "@opengeni/testing/process";
import {
  CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
  createTurnWorkerTuner,
} from "../../apps/worker/src/concurrency";
import {
  createTemporalSessionSignalPort,
  fenceTemporalSessionActivities,
  lazilyFencedTemporalSessionActivities,
} from "@opengeni/orchestrator";
import { runOrchestratorMigrationSweep } from "@opengeni/orchestrator/testing";
import { turnTaskQueue } from "../../apps/worker/src/workflows/activities";
import { rawRows } from "../../packages/db/src/database";
import { sql } from "drizzle-orm";
import {
  acquireOrchestratorTestDatabase,
  postgresTestWorker,
  type OrchestratorTestDatabase,
} from "./helpers/orchestrator";

// Cutover between the Temporal engine and the Postgres orchestrator
// (docs/postgres-orchestrator.md §3) with a real Temporal server, a real
// Temporal worker running the real `sessionWorkflow`, and the coordinator on
// a real PostgreSQL database, sharing one set of in-memory activities. The
// invariant under test: Temporal and the coordinator never run one session's
// turn at the same time, and no queued turn is lost or run twice.

const testTimeoutMs = 120_000;
const workflowDefinitionsPath = new URL("../../apps/worker/src/workflows.ts", import.meta.url)
  .pathname;

type Item = { item: string; engine: OrchestratorBackend };

/** One durable queue per session, shared by both engines' activities. */
function sharedSessions(options: { turnMs?: () => number } = {}) {
  const queues = new Map<string, string[]>();
  const active = new Map<string, number>();
  const ran: Array<Item & { sessionId: string }> = [];
  const started: Array<Item & { sessionId: string }> = [];
  const timeline: Array<{
    sessionId: string;
    item: string;
    engine: OrchestratorBackend;
    runId: string;
    phase: "start" | "end";
    at: number;
  }> = [];
  const gates = new Map<string, Promise<void>>();
  let overlap = 0;
  let approvals = new Map<string, string>();
  const queue = (sessionId: string) => {
    let items = queues.get(sessionId);
    if (!items) queues.set(sessionId, (items = []));
    return items;
  };
  const activities = {
    peekSessionWork: async (input: { sessionId: string }) => {
      if (approvals.get(input.sessionId) === "waiting") {
        return {
          kind: "approval-wait",
          humanInputRequestId: "request-1",
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        };
      }
      const approved = approvals.get(input.sessionId);
      if (approved && approved !== "done")
        return { kind: "approval-pending", triggerEventId: approved };
      return queue(input.sessionId).length > 0 ? { kind: "runnable" } : { kind: "idle" };
    },
    markSessionIdle: async () => undefined,
    failSessionAttempt: async () => undefined,
    // No durable interruption exists here, so a control wake (for example a
    // handover request) is stale, as in production: a turn is cancelled only
    // for a real pause, stop or steer.
    settleSessionInterruptions: async () => ({ action: "stale" }),
    expireSessionHumanInput: async () => ({ action: "pending" }),
    runAgentTurn: async (input: {
      sessionId: string;
      attemptId: string;
      workflowRunId: string;
      trigger: { kind: string };
    }) => {
      const engine: OrchestratorBackend = input.workflowRunId.startsWith("pg:")
        ? "postgres"
        : "temporal";
      const count = (active.get(input.sessionId) ?? 0) + 1;
      active.set(input.sessionId, count);
      if (count > 1) overlap += 1;
      try {
        if (input.trigger.kind === "approval") {
          approvals.set(input.sessionId, "done");
          ran.push({ sessionId: input.sessionId, item: "approval", engine });
          return { status: "idle", turnId: "approval", attemptId: input.attemptId };
        }
        const item = queue(input.sessionId)[0];
        if (!item) return { status: "unclaimed", reason: "no-work" };
        started.push({ sessionId: input.sessionId, item, engine });
        timeline.push({
          sessionId: input.sessionId,
          item,
          engine,
          runId: input.workflowRunId,
          phase: "start",
          at: Date.now(),
        });
        await gates.get(item);
        await new Promise((resolve) => setTimeout(resolve, options.turnMs?.() ?? 20));
        queue(input.sessionId).shift();
        ran.push({ sessionId: input.sessionId, item, engine });
        timeline.push({
          sessionId: input.sessionId,
          item,
          engine,
          runId: input.workflowRunId,
          phase: "end",
          at: Date.now(),
        });
        return { status: "idle", turnId: item, attemptId: input.attemptId };
      } finally {
        active.set(input.sessionId, (active.get(input.sessionId) ?? 1) - 1);
      }
    },
  };
  return {
    activities,
    queue,
    ran,
    started,
    timeline,
    gate(item: string) {
      let release: () => void = () => undefined;
      gates.set(item, new Promise<void>((resolve) => (release = resolve)));
      return () => release();
    },
    setApproval(sessionId: string, state: string | undefined) {
      if (state === undefined) approvals.delete(sessionId);
      else approvals.set(sessionId, state);
    },
    resetApprovals() {
      approvals = new Map();
    },
    get overlap() {
      return overlap;
    },
  };
}

describe("Postgres orchestrator cutover", () => {
  let services: TestServices;
  let connection: Connection;
  let nativeConnection: NativeConnection;
  let temporal: Client;
  let database: OrchestratorTestDatabase;

  beforeAll(async () => {
    database = await acquireOrchestratorTestDatabase("orchestrator-cutover");
    const externalTemporalHost = process.env.OPENGENI_TEST_TEMPORAL_HOST?.trim();
    services = externalTemporalHost
      ? ({ temporalHost: externalTemporalHost, down: async () => undefined } as TestServices)
      : await startTestServices({ temporal: true });
    connection = await Connection.connect({ address: services.temporalHost });
    nativeConnection = await NativeConnection.connect({ address: services.temporalHost });
    temporal = new Client({ connection });
  }, 300_000);

  afterAll(async () => {
    await connection?.close();
    await nativeConnection?.close();
    await services?.down();
    await database?.close();
  }, 60_000);

  /** Both engines on one queue, as in one transitional worker process. */
  async function engines(
    taskQueue: string,
    shared: ReturnType<typeof sharedSessions>,
    options: {
      /**
       * The Temporal worker stands for a process that started Temporal-only
       * (default settings, no marker yet): its peeks are fenced only once
       * this returns true (its 30 s marker re-read found the marker).
       */
      temporalSawMarker?: () => boolean;
      /** Holds a Temporal peek's answer back, so its run is still open meanwhile. */
      beforeTemporalPeekAnswer?: (answer: { kind: string }) => Promise<void>;
    } = {},
  ) {
    const defaults = {
      enqueueGoalRetryWake: async () => undefined,
      maybeContinueGoal: async () => ({ action: "none" }),
      getCodexCapacityWait: async () => null,
      reconcileCodexCapacityWait: async () => ({ action: "stale" }),
      reconcileSessionAttemptQuiescence: async () => ({ action: "stale" }),
      reserveScheduledTaskStartSlot: async () => ({ delayMs: 0 }),
      ...shared.activities,
    };
    const { runAgentTurn, ...control } = defaults;
    const fenced = options.temporalSawMarker
      ? lazilyFencedTemporalSessionActivities(control, () =>
          options.temporalSawMarker!()
            ? fenceTemporalSessionActivities(control, { db: database.db, taskQueue })
            : undefined,
        )
      : fenceTemporalSessionActivities(control, { db: database.db, taskQueue });
    const temporalActivities = {
      ...fenced,
      peekSessionWork: async (input: { sessionId: string }) => {
        const answer = await fenced.peekSessionWork(input);
        await options.beforeTemporalPeekAnswer?.(answer);
        return answer;
      },
    };
    const [temporalControl, temporalTurns] = await Promise.all([
      Worker.create({
        connection: nativeConnection,
        namespace: "default",
        taskQueue,
        workflowsPath: workflowDefinitionsPath,
        activities: temporalActivities,
        maxConcurrentActivityTaskExecutions: CONTROL_WORKER_MAX_CONCURRENT_ACTIVITIES,
      }),
      Worker.create({
        connection: nativeConnection,
        namespace: "default",
        taskQueue: turnTaskQueue(taskQueue),
        activities: { runAgentTurn },
        tuner: createTurnWorkerTuner({
          memorySnapshot: () => ({
            currentBytes: 256 * 1024 * 1024,
            limitBytes: 4 * 1024 * 1024 * 1024,
            source: "cgroup-v2",
          }),
        }).tuner,
      }),
    ]);
    const postgres = postgresTestWorker(database, taskQueue, shared.activities, {
      parkAfterMs: 500,
    });
    const runs = [temporalControl.run(), temporalTurns.run(), postgres.run()];
    const port = createTemporalSessionSignalPort(temporal);
    const router = (
      primary: OrchestratorBackend,
      primaryFor?: (workspaceId: string) => OrchestratorBackend,
    ) =>
      createOrchestratorSessionRouter({
        db: database.db,
        engines: { primary, temporal: true, postgres: true },
        temporal: port,
        ...(primaryFor ? { primaryFor } : {}),
      });
    return {
      port,
      router,
      postgres,
      async stop() {
        temporalControl.shutdown();
        temporalTurns.shutdown();
        postgres.shutdown();
        await Promise.all(runs);
      },
    };
  }

  const session = (taskQueue: string): OrchestratorSessionIdentity => {
    const sessionId = crypto.randomUUID();
    return {
      sessionId,
      accountId: crypto.randomUUID(),
      workspaceId: crypto.randomUUID(),
      workflowId: `session-${sessionId}`,
      taskQueue,
    };
  };

  /** A session with real account, workspace and session rows. */
  const storedSession = async (taskQueue: string): Promise<OrchestratorSessionIdentity> => {
    const access = await bootstrapWorkspace(database.db, {
      accountExternalSource: "test",
      accountExternalId: crypto.randomUUID(),
      accountName: "Moved workspace",
      workspaceExternalSource: "test",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "Moved workspace",
      subjectId: crypto.randomUUID(),
    });
    const grant = access.workspaceGrants[0]!;
    const stored = await createSession(database.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "moved",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    return {
      sessionId: stored.id,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      workflowId: `session-${stored.id}`,
      taskQueue,
    };
  };

  const startTemporal = (target: OrchestratorSessionIdentity) =>
    temporal.workflow.start("sessionWorkflow", {
      taskQueue: target.taskQueue,
      workflowId: target.workflowId,
      args: [
        {
          accountId: target.accountId,
          workspaceId: target.workspaceId,
          sessionId: target.sessionId,
        },
      ],
    });

  const temporalRunning = async (workflowId: string) => {
    try {
      return (await temporal.workflow.getHandle(workflowId).describe()).status.name === "RUNNING";
    } catch {
      return false;
    }
  };

  const dispatchCount = async (sessionId: string) =>
    (
      await rawRows<{ n: number }>(
        database.db,
        sql`select count(*)::int as n from orchestrator_turn_dispatches where session_id = ${sessionId}::uuid`,
      )
    )[0]?.n ?? 0;

  /** A message delivered straight to Temporal, as an API on the pre-orchestrator client does. */
  const staleSignalWithStart = (target: OrchestratorSessionIdentity, eventId: string) =>
    temporal.workflow.signalWithStart("sessionWorkflow", {
      taskQueue: target.taskQueue,
      workflowId: target.workflowId,
      workflowIdReusePolicy: "ALLOW_DUPLICATE",
      args: [
        {
          accountId: target.accountId,
          workspaceId: target.workspaceId,
          sessionId: target.sessionId,
        },
      ],
      signal: "userMessage",
      signalArgs: [eventId],
    });

  const postgresIdle = async (sessionId: string) => {
    const row = await readOrchestratorSession(database.db, sessionId);
    return row?.leaseOwner === null && row.nextWakeAtMs === null;
  };

  test(
    "under the cutover procedure every process fences: a stale signal-with-start of a Postgres-owned session ends at the fence and Postgres runs the turn",
    async () => {
      const taskQueue = `pg-cutover-${crypto.randomUUID()}`;
      const shared = sharedSessions();
      // Phase (a) of the procedure put the Postgres engine (and so the fence)
      // into every process before any process became Postgres primary.
      const env = await engines(taskQueue, shared);
      try {
        const target = session(taskQueue);
        shared.queue(target.sessionId).push("t1");
        expect(await env.router("postgres").deliver(target, { kind: "queueChanged" })).toBe(
          "postgres",
        );
        await waitFor(() => shared.ran.length === 1);
        await waitFor(() => postgresIdle(target.sessionId));
        shared.queue(target.sessionId).push("t2");
        const stale = await staleSignalWithStart(target, "e2");
        // The Temporal run peeks, is fenced and closes; the fence passes the
        // wake on to the Postgres owner, which runs the turn.
        await stale.result();
        await waitFor(() => shared.ran.length === 2);
        expect(shared.ran.map((entry) => [entry.item, entry.engine])).toEqual([
          ["t1", "postgres"],
          ["t2", "postgres"],
        ]);
        expect(shared.overlap).toBe(0);
        expect((await readOrchestratorSession(database.db, target.sessionId))?.backend).toBe(
          "postgres",
        );
      } finally {
        await env.stop();
      }
    },
    testTimeoutMs,
  );

  test(
    "a process that started Temporal-only fences as soon as its marker re-read finds the marker",
    async () => {
      const taskQueue = `pg-cutover-${crypto.randomUUID()}`;
      const shared = sharedSessions();
      let sawMarker = false;
      const env = await engines(taskQueue, shared, { temporalSawMarker: () => sawMarker });
      try {
        const target = session(taskQueue);
        // Before the marker the Temporal process runs exactly as before.
        shared.queue(target.sessionId).push("t0");
        const before = await staleSignalWithStart(target, "e0");
        await before.result();
        expect(shared.ran.map((entry) => [entry.item, entry.engine])).toEqual([["t0", "temporal"]]);
        // The unfenced run left no ownership record. The old process's
        // re-read finds the marker, and a Postgres-primary router moves the
        // closed session to Postgres.
        await waitFor(async () => !(await temporalRunning(target.workflowId)));
        sawMarker = true;
        shared.queue(target.sessionId).push("t1");
        expect(await env.router("postgres").deliver(target, { kind: "queueChanged" })).toBe(
          "postgres",
        );
        await waitFor(() => shared.ran.length === 2);
        await waitFor(() => postgresIdle(target.sessionId));
        // A stale signal-with-start now ends at that process's fence.
        shared.queue(target.sessionId).push("t2");
        const stale = await staleSignalWithStart(target, "e2");
        await stale.result();
        await waitFor(() => shared.ran.length === 3);
        expect(shared.ran.map((entry) => [entry.item, entry.engine])).toEqual([
          ["t0", "temporal"],
          ["t1", "postgres"],
          ["t2", "postgres"],
        ]);
        expect(shared.overlap).toBe(0);
      } finally {
        await env.stop();
      }
    },
    testTimeoutMs,
  );

  test(
    "Postgres primary: a wake for a live Temporal run goes to that run; once it closed the session moves to Postgres",
    async () => {
      const taskQueue = `pg-cutover-${crypto.randomUUID()}`;
      const shared = sharedSessions();
      const env = await engines(taskQueue, shared);
      try {
        const target = session(taskQueue);
        const router = env.router("postgres");
        // Started by Temporal before the cutover; its first turn is running.
        shared.queue(target.sessionId).push("t1");
        const release = shared.gate("t1");
        const first = await startTemporal(target);
        await waitFor(() => shared.started.some((entry) => entry.item === "t1"));
        shared.queue(target.sessionId).push("t2");
        expect(await router.deliver(target, { kind: "userMessage", eventId: "e2" })).toBe(
          "temporal",
        );
        release();
        await first.result();
        expect(shared.ran.map((entry) => [entry.item, entry.engine])).toEqual([
          ["t1", "temporal"],
          ["t2", "temporal"],
        ]);
        expect(await dispatchCount(target.sessionId)).toBe(0);
        // The Temporal run closed: the next wake flips the owner and Postgres runs it.
        shared.queue(target.sessionId).push("t3");
        expect(await router.deliver(target, { kind: "userMessage", eventId: "e3" })).toBe(
          "postgres",
        );
        await waitFor(() => shared.ran.some((entry) => entry.item === "t3"));
        expect(shared.ran.at(-1)).toEqual({
          sessionId: target.sessionId,
          item: "t3",
          engine: "postgres",
        });
        expect((await readOrchestratorSession(database.db, target.sessionId))?.backend).toBe(
          "postgres",
        );
        expect(shared.overlap).toBe(0);
      } finally {
        await env.stop();
      }
    },
    testTimeoutMs,
  );

  test(
    "after the flip, an older release's Temporal signal-with-start is fenced and its wake passes to Postgres",
    async () => {
      const taskQueue = `pg-cutover-${crypto.randomUUID()}`;
      const shared = sharedSessions();
      const env = await engines(taskQueue, shared);
      try {
        const target = session(taskQueue);
        // No Temporal history: the first wake creates the Postgres row.
        shared.queue(target.sessionId).push("t1");
        expect(await env.router("postgres").deliver(target, { kind: "queueChanged" })).toBe(
          "postgres",
        );
        await waitFor(() => shared.ran.length === 1);
        await waitFor(async () => {
          const row = await readOrchestratorSession(database.db, target.sessionId);
          return row?.leaseOwner === null && row.nextWakeAtMs === null;
        });
        // A pod of the previous release still signals Temporal directly. Its
        // block on the queue lands while Postgres is idle.
        shared.queue(target.sessionId).push("t2");
        const stale = await temporal.workflow.signalWithStart("sessionWorkflow", {
          taskQueue,
          workflowId: target.workflowId,
          workflowIdReusePolicy: "ALLOW_DUPLICATE",
          args: [
            {
              accountId: target.accountId,
              workspaceId: target.workspaceId,
              sessionId: target.sessionId,
            },
          ],
          signal: "userMessage",
          signalArgs: ["e2"],
        });
        // The Temporal run peeks, is fenced (deleted) and closes without a turn.
        await stale.result();
        await waitFor(() => shared.ran.some((entry) => entry.item === "t2"));
        expect(shared.ran.map((entry) => entry.engine)).toEqual(["postgres", "postgres"]);
        expect(shared.overlap).toBe(0);
      } finally {
        await env.stop();
      }
    },
    testTimeoutMs,
  );

  test(
    "Temporal primary (rollback): a closed Postgres-owned session flips back and a Temporal run starts",
    async () => {
      const taskQueue = `pg-cutover-${crypto.randomUUID()}`;
      const shared = sharedSessions();
      const env = await engines(taskQueue, shared);
      try {
        const target = session(taskQueue);
        shared.queue(target.sessionId).push("t1");
        expect(await env.router("postgres").deliver(target, { kind: "queueChanged" })).toBe(
          "postgres",
        );
        await waitFor(() => shared.ran.length === 1);
        await waitFor(async () => {
          const row = await readOrchestratorSession(database.db, target.sessionId);
          return row?.leaseOwner === null && row.nextWakeAtMs === null;
        });
        shared.queue(target.sessionId).push("t2");
        expect(
          await env.router("temporal").deliver(target, { kind: "userMessage", eventId: "e2" }),
        ).toBe("temporal");
        await waitFor(() => shared.ran.length === 2);
        expect(shared.ran.map((entry) => entry.engine)).toEqual(["postgres", "temporal"]);
        const row = await readOrchestratorSession(database.db, target.sessionId);
        expect(row?.backend).toBe("temporal");
        // The owed Temporal start was settled.
        expect(row?.nextWakeAtMs).toBeNull();
        await temporal.workflow.getHandle(target.workflowId).result();
        expect(shared.overlap).toBe(0);
      } finally {
        await env.stop();
      }
    },
    testTimeoutMs,
  );

  test(
    "the migration sweep moves an idle waiting loop in both directions",
    async () => {
      const taskQueue = `pg-cutover-${crypto.randomUUID()}`;
      const shared = sharedSessions();
      const env = await engines(taskQueue, shared);
      try {
        const target = session(taskQueue);
        // A Temporal run waiting for an approval: no wake would move it.
        shared.setApproval(target.sessionId, "waiting");
        const waiting = await startTemporal(target);
        await waitFor(
          async () =>
            (await readOrchestratorSession(database.db, target.sessionId))?.temporalSeenAtMs !=
            null,
        );
        const sweep = (primary: OrchestratorBackend) =>
          runOrchestratorMigrationSweep({
            db: database.db,
            primary,
            temporal,
            port: env.port,
            taskQueue,
            limit: 50,
          });
        // Visibility can lag the start; sweep until the handover is requested.
        await waitFor(
          async () =>
            (await sweep("postgres")).handoversRequested > 0 ||
            (await readOrchestratorSession(database.db, target.sessionId))?.handoverRequested ===
              true,
        );
        await waiting.result();
        // The denied Temporal run moved the session to Postgres itself; a
        // later sweep has nothing left to flip.
        expect((await readOrchestratorSession(database.db, target.sessionId))?.backend).toBe(
          "postgres",
        );
        expect((await sweep("postgres")).flipped).toBe(0);
        // The coordinator re-derives the wait from the database and parks it.
        await waitFor(async () => {
          const row = await readOrchestratorSession(database.db, target.sessionId);
          return (
            row?.backend === "postgres" &&
            row.epoch > 1 &&
            row.leaseOwner === null &&
            row.nextWakeAtMs !== null
          );
        });
        expect(await temporalRunning(target.workflowId)).toBe(false);
        // Rollback: the parked Postgres loop moves back to a Temporal run.
        const back = await sweep("temporal");
        expect(back.flipped).toBe(1);
        await waitFor(() => temporalRunning(target.workflowId));
        // The approval now resumes on Temporal.
        shared.setApproval(target.sessionId, "approval-event");
        expect(
          await env
            .router("temporal")
            .deliver(target, { kind: "approvalDecision", eventId: "approval-event" }),
        ).toBe("temporal");
        await temporal.workflow.getHandle(target.workflowId).result();
        expect(shared.ran).toEqual([
          { sessionId: target.sessionId, item: "approval", engine: "temporal" },
        ]);
        expect(shared.overlap).toBe(0);
      } finally {
        await env.stop();
      }
    },
    testTimeoutMs,
  );

  test(
    "a session that moves back while its denied Temporal run is closing is run by that run",
    async () => {
      const taskQueue = `pg-cutover-${crypto.randomUUID()}`;
      const shared = sharedSessions();
      let denied = 0;
      let release: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (release = resolve));
      const env = await engines(taskQueue, shared, {
        beforeTemporalPeekAnswer: async (answer) => {
          if (answer.kind !== "deleted") return;
          denied += 1;
          if (denied === 1) await held;
        },
      });
      try {
        const target = session(taskQueue);
        shared.queue(target.sessionId).push("t1");
        await env.router("postgres").deliver(target, { kind: "queueChanged" });
        await waitFor(() => shared.ran.length === 1);
        await waitFor(() => postgresIdle(target.sessionId));
        // A Temporal run is denied; it has not read the answer yet.
        const closing = await staleSignalWithStart(target, "e1");
        await waitFor(() => denied === 1);
        await waitFor(() => postgresIdle(target.sessionId));
        // The session moves back, and the start it is owed reaches the closing run.
        shared.queue(target.sessionId).push("t2");
        expect(
          await env.router("temporal").deliver(target, { kind: "userMessage", eventId: "e2" }),
        ).toBe("temporal");
        const row = await readOrchestratorSession(database.db, target.sessionId);
        expect([row?.backend, row?.nextWakeAtMs]).toEqual(["temporal", null]);
        release();
        await closing.result();
        expect(shared.ran.map((entry) => [entry.item, entry.engine])).toEqual([
          ["t1", "postgres"],
          ["t2", "temporal"],
        ]);
        // Without a further signal a denied run still ends at its first answer.
        expect(denied).toBe(1);
        expect(shared.overlap).toBe(0);
      } finally {
        release();
        await env.stop();
      }
    },
    testTimeoutMs,
  );

  test(
    "random wakes, flips and sweeps never run one session on both engines at once",
    async () => {
      const taskQueue = `pg-cutover-${crypto.randomUUID()}`;
      const shared = sharedSessions({ turnMs: () => 10 + Math.floor(Math.random() * 60) });
      const env = await engines(taskQueue, shared);
      try {
        const targets = Array.from({ length: 6 }, () => session(taskQueue));
        // Mixed releases during a rolling deploy: some pods route with
        // Postgres primary, others with Temporal primary, and both sweep.
        const routers = [env.router("postgres"), env.router("temporal")];
        let pushed = 0;
        // Half the sessions start on Temporal, as before the cutover.
        for (const target of targets.slice(0, 3)) {
          shared.queue(target.sessionId).push(`${target.sessionId}:${pushed++}`);
          await startTemporal(target);
        }
        const wakes = Array.from({ length: 60 }, (_, index) => async () => {
          await new Promise((resolve) =>
            setTimeout(resolve, Math.floor(Math.random() * 40) + index * 15),
          );
          const target = targets[Math.floor(Math.random() * targets.length)]!;
          shared.queue(target.sessionId).push(`${target.sessionId}:${pushed++}`);
          const router = routers[Math.floor(Math.random() * routers.length)]!;
          await router.deliver(target, { kind: "userMessage", eventId: crypto.randomUUID() });
          if (index % 10 === 0) {
            await runOrchestratorMigrationSweep({
              db: database.db,
              primary: index % 20 === 0 ? "postgres" : "temporal",
              temporal,
              port: env.port,
              taskQueue,
              limit: 50,
            });
          }
        });
        await Promise.all(wakes.map((wake) => wake()));
        // Settle: everything left is delivered once more and drains.
        for (const target of targets) {
          await env.router("postgres").deliver(target, { kind: "queueChanged" });
        }
        try {
          await waitFor(
            () => targets.every((target) => shared.queue(target.sessionId).length === 0),
            {
              timeoutMs: 60_000,
            },
          );
        } catch (error) {
          const stuck = [];
          for (const target of targets) {
            if (shared.queue(target.sessionId).length === 0) continue;
            stuck.push({
              queued: shared.queue(target.sessionId).length,
              row: await readOrchestratorSession(database.db, target.sessionId),
              temporalRunning: await temporalRunning(target.workflowId),
            });
          }
          throw new Error(`sessions did not drain: ${JSON.stringify(stuck, null, 2)}`, {
            cause: error,
          });
        }
        const seen = new Set<string>();
        const repeated = new Set<string>();
        for (const entry of shared.ran) {
          if (seen.has(entry.item)) repeated.add(entry.sessionId);
          seen.add(entry.item);
        }
        if (shared.overlap > 0 || repeated.size > 0) {
          const affected =
            repeated.size > 0 ? repeated : new Set(targets.map((target) => target.sessionId));
          throw new Error(
            `overlap ${shared.overlap}; timeline: ${JSON.stringify(
              shared.timeline.filter((entry) => affected.has(entry.sessionId)),
              null,
              1,
            )}`,
          );
        }
        expect(shared.ran).toHaveLength(pushed);
        expect(new Set(shared.ran.map((entry) => entry.item)).size).toBe(pushed);
        expect(new Set(shared.ran.map((entry) => entry.engine))).toEqual(
          new Set(["temporal", "postgres"]),
        );
        expect(shared.overlap).toBe(0);
      } finally {
        await env.stop();
      }
    },
    testTimeoutMs,
  );

  test(
    "per workspace with a Temporal primary: a listed workspace moves to Postgres and back while another stays on Temporal, every turn once",
    async () => {
      const taskQueue = `pg-cutover-${crypto.randomUUID()}`;
      const shared = sharedSessions();
      const env = await engines(taskQueue, shared);
      const routing = await createOrchestratorWorkspaceRouting({
        db: database.db,
        primary: "temporal",
        refreshMs: 100,
      });
      try {
        // The sweep reads a moving workspace's sessions from the database.
        const moved = await storedSession(taskQueue);
        const stays = session(taskQueue);
        const router = env.router("temporal", routing.primaryFor);
        const cursor: OrchestratorMigrationSweepCursor = {};
        const sweep = () =>
          runOrchestratorMigrationSweep({
            db: database.db,
            primary: "temporal",
            temporal,
            port: env.port,
            taskQueue,
            limit: 50,
            workspaces: routing,
            cursor,
          });
        const listed = async () =>
          (await listOrchestratorWorkspaceEngines(database.db)).rows.find(
            (row) => row.workspaceId === moved.workspaceId,
          );
        // Both sessions wait for an approval on Temporal: no wake would move them.
        shared.setApproval(moved.sessionId, "waiting");
        shared.setApproval(stays.sessionId, "waiting");
        const movedRun = await startTemporal(moved);
        await startTemporal(stays);
        for (const target of [moved, stays]) {
          await waitFor(
            async () =>
              (await readOrchestratorSession(database.db, target.sessionId))?.temporalSeenAtMs !=
              null,
          );
        }

        // Move the first workspace to Postgres (no process is registered here,
        // so the routing's next read makes it effective; it switches a fixed
        // delay later).
        await requestOrchestratorWorkspaceEngine(database.operator, {
          workspaceId: moved.workspaceId,
          engine: "postgres",
        });
        await routing.refresh();
        expect(routing.primaryFor(moved.workspaceId)).toBe("temporal");
        await reachOrchestratorWorkspaceMoveSwitch(database.db, moved.workspaceId);
        await routing.refresh();
        expect(routing.primaryFor(moved.workspaceId)).toBe("postgres");
        expect(routing.primaryFor(stays.workspaceId)).toBe("temporal");
        // The sweep asks the listed workspace's waiting Temporal loop to hand over.
        await waitFor(
          async () =>
            (await sweep()).handoversRequested > 0 ||
            (await readOrchestratorSession(database.db, moved.sessionId))?.handoverRequested ===
              true,
        );
        await movedRun.result();
        await waitFor(async () => {
          await sweep();
          return (
            (await readOrchestratorSession(database.db, moved.sessionId))?.backend === "postgres"
          );
        });
        // The other workspace's loop was left alone.
        expect(await temporalRunning(stays.workflowId)).toBe(true);
        expect(
          (await readOrchestratorSession(database.db, stays.sessionId))?.handoverRequested,
        ).toBe(false);

        // New work follows each workspace's engine.
        shared.setApproval(moved.sessionId, "approval-moved");
        expect(
          await router.deliver(moved, { kind: "approvalDecision", eventId: "approval-moved" }),
        ).toBe("postgres");
        shared.setApproval(stays.sessionId, "approval-stays");
        expect(
          await router.deliver(stays, { kind: "approvalDecision", eventId: "approval-stays" }),
        ).toBe("temporal");
        await waitFor(() => shared.ran.length === 2);
        shared.queue(moved.sessionId).push("m1");
        expect(await router.deliver(moved, { kind: "queueChanged" })).toBe("postgres");
        shared.queue(stays.sessionId).push("s1");
        expect(await router.deliver(stays, { kind: "queueChanged" })).toBe("temporal");
        await waitFor(() => shared.ran.length === 4);
        // Nothing of the workspace is left on Temporal: the move settles.
        await waitFor(async () => {
          await sweep();
          return (await listed())?.state === "settled";
        });
        // One process sweeps at a time: a second one skips while the first runs.
        const other = database.pool();
        try {
          expect(
            await asOrchestratorMigrationSweeper(database.db, taskQueue, () =>
              asOrchestratorMigrationSweeper(other.db, taskQueue, async () => "second"),
            ),
          ).toBeNull();
          expect(
            await asOrchestratorMigrationSweeper(other.db, taskQueue, async () => "alone"),
          ).toBe("alone");
        } finally {
          await other.close();
        }

        // Per-workspace rollback: back to Temporal once its loop is idle.
        await waitFor(() => postgresIdle(moved.sessionId));
        await requestOrchestratorWorkspaceEngine(database.operator, {
          workspaceId: moved.workspaceId,
          engine: "temporal",
        });
        await reachOrchestratorWorkspaceMoveSwitch(database.db, moved.workspaceId);
        await routing.refresh();
        expect(routing.primaryFor(moved.workspaceId)).toBe("temporal");
        await waitFor(async () => {
          await sweep();
          return (
            (await readOrchestratorSession(database.db, moved.sessionId))?.backend === "temporal"
          );
        });
        shared.queue(moved.sessionId).push("m2");
        expect(await router.deliver(moved, { kind: "queueChanged" })).toBe("temporal");
        await waitFor(() => shared.ran.length === 5);
        await waitFor(async () => {
          await sweep();
          return (await listed())?.state === "settled";
        });
        // A settled move back to Temporal is forgotten: the list empties.
        expect(await forgetSettledOrchestratorWorkspaces(database.db, 0)).toBe(1);
        expect(await listed()).toBeUndefined();

        expect(shared.ran.map((entry) => [entry.sessionId, entry.item, entry.engine])).toEqual(
          expect.arrayContaining([
            [moved.sessionId, "approval", "postgres"],
            [stays.sessionId, "approval", "temporal"],
            [moved.sessionId, "m1", "postgres"],
            [stays.sessionId, "s1", "temporal"],
            [moved.sessionId, "m2", "temporal"],
          ]),
        );
        expect(shared.ran).toHaveLength(5);
        expect(shared.overlap).toBe(0);
      } finally {
        routing.close();
        await env.stop();
      }
    },
    testTimeoutMs,
  );
});
