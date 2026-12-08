import { ORCHESTRATOR_TURN_ACTIVITY } from "@opengeni/core";
import { availableParallelism } from "node:os";
import postgres from "postgres";
import { testSettings } from "@opengeni/testing";
import { acquireSharedTestDatabase } from "@opengeni/testing/shared-pg";
import { createDb } from "@opengeni/db";
import {
  createOrchestratorNotificationSource,
  fixedTurnAdmission,
  PostgresSessionCoordinator,
  PostgresTurnRunner,
  signalOrchestratorSession,
} from "@opengeni/orchestrator";
import { ORCHESTRATOR_CHANNELS } from "@opengeni/orchestrator/testing";
import { orchestratorEnginePoolMax } from "../../apps/worker/src/orchestrator/runtime";
import { runSessionLoop } from "../../apps/worker/src/orchestrator/session-loop";
import { turnTaskQueue } from "../../apps/worker/src/workflows/activities";

// Hot-path benchmark of the Postgres orchestrator on a real PostgreSQL with
// pg_stat_statements (docs/postgres-orchestrator.md, "Benchmark"). A control
// process (session coordinator) and a turn process (turn runner) run as
// separate child processes with production defaults; this parent plays the
// API: it starts BENCH_SESSIONS sessions and sends each BENCH_TURNS user
// messages with a think time between them. The activities are stand-ins:
// work is a counter in a bench table and a turn sleeps BENCH_TURN_MS, so the
// numbers are the engine's own cost (leases, wakes, dispatch, NOTIFY), not
// the product's activities.
//
// Reports, per completed turn: statements, WAL bytes, shared buffer hits,
// rows locked (rows of UPDATE/DELETE/INSERT and SELECT … FOR UPDATE/SHARE),
// rows written to the engine's tables (inserts, updates and deletes from the
// table statistics) and notifications; connections opened per process (plus its LISTEN
// connection); idle statements per second per process; and wake_to_loop,
// dispatch_to_start and settle_to_loop p50/p95/p99 as the engine measures them.
//
//   OPENGENI_TEST_PG_URL=… bun scripts/operator/bench-postgres-orchestrator.ts
//   BENCH_SESSIONS=200 BENCH_TURNS=5 BENCH_TURN_MS=50 BENCH_THINK_MS=200
//   BENCH_IDLE_SECONDS=20 BENCH_TURN_SLOTS=<sessions> BENCH_LABEL=baseline BENCH_JSON=out.json

const role = process.env.BENCH_ROLE;
const WORK_TABLE = "orchestrator_bench_work";

type ChildReport = {
  role: string;
  connectionsOpened: number;
  stages: Record<string, number[]>;
};

if (role === "control" || role === "turn") await runChild(role);
else await runParent();

async function runChild(childRole: "control" | "turn"): Promise<void> {
  const appUrl = process.env.BENCH_APP_URL!;
  const taskQueue = process.env.BENCH_TASK_QUEUE!;
  const turnMs = Number(process.env.BENCH_TURN_MS ?? 50);
  let connectionsOpened = 0;
  // The engine's own pool, as the worker opens it (activities keep the shared pool).
  const client = createDb(appUrl, {
    max: orchestratorEnginePoolMax(testSettings(), childRole),
    poolObserver: (observation) => {
      if (observation.kind === "connection_opened") connectionsOpened += 1;
    },
  });
  const stages: Record<string, number[]> = {};
  const observability = {
    observeHistogram: (input: { labels?: Record<string, string>; value: number }) => {
      const stage = input.labels?.stage;
      if (stage) (stages[stage] ??= []).push(input.value * 1000);
    },
  };
  const notifications = createOrchestratorNotificationSource(appUrl);
  const work = postgres(appUrl, { max: 2, prepare: false, onnotice: () => {} });
  let stop: () => Promise<void>;
  if (childRole === "control") {
    const coordinator = new PostgresSessionCoordinator({
      db: client.db,
      taskQueue,
      notifications,
      observability,
      wakeOutboxPump: false,
      workflow: runSessionLoop,
      activities: {
        peekSessionWork: async (input: { sessionId: string }) => {
          const [row] = await work<{ pending: number }[]>`
            select pending from ${work(WORK_TABLE)} where session_id = ${input.sessionId}`;
          return (row?.pending ?? 0) > 0 ? { kind: "runnable" } : { kind: "idle" };
        },
        markSessionIdle: async () => undefined,
        failSessionAttempt: async () => undefined,
        settleSessionInterruptions: async () => ({ action: "stale" }),
        enqueueGoalRetryWake: async () => undefined,
        maybeContinueGoal: async () => ({ action: "none" }),
        getCodexCapacityWait: async () => null,
        reconcileCodexCapacityWait: async () => ({ action: "stale" }),
        reconcileSessionAttemptQuiescence: async () => ({ action: "stale" }),
        reserveScheduledTaskStartSlot: async () => ({ delayMs: 0 }),
      },
    });
    coordinator.start();
    stop = () => coordinator.shutdown();
  } else {
    const runner = new PostgresTurnRunner({
      turn: ORCHESTRATOR_TURN_ACTIVITY,
      db: client.db,
      taskQueue: turnTaskQueue(taskQueue),
      notifications,
      observability,
      // Enough turn slots for every session by default, so turn capacity does
      // not queue turns and dispatch_to_start measures the engine.
      admission: fixedTurnAdmission(
        Number(
          process.env.BENCH_TURN_SLOTS ?? Math.max(64, Number(process.env.BENCH_SESSIONS ?? 200)),
        ),
      ),
      activities: {
        runAgentTurn: async (input: { sessionId: string; attemptId: string }) => {
          await Bun.sleep(turnMs);
          await work`
            update ${work(WORK_TABLE)} set pending = pending - 1, done = done + 1
            where session_id = ${input.sessionId} and pending > 0`;
          return { status: "idle", turnId: crypto.randomUUID(), attemptId: input.attemptId };
        },
      },
    });
    runner.start();
    stop = () => runner.shutdown();
  }
  process.stdout.write(`${JSON.stringify({ ready: childRole })}\n`);
  // A persistent listener: a dependency's SIGTERM cleanup exits the process
  // when no other listener is left, which would cut the shutdown short.
  await new Promise<void>((resolve) => process.on("SIGTERM", () => resolve()));
  await stop();
  await notifications.close();
  await work.end();
  await client.close();
  const report: ChildReport = { role: childRole, connectionsOpened, stages };
  process.stdout.write(`${JSON.stringify({ report })}\n`);
  process.exit(0);
}

type Child = { process: Bun.Subprocess<"ignore", "pipe", "inherit">; report: Promise<ChildReport> };

function spawnChild(childRole: "control" | "turn", env: Record<string, string>): Promise<Child> {
  const child = Bun.spawn(["bun", import.meta.path], {
    env: { ...process.env, ...env, BENCH_ROLE: childRole },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  let ready: () => void = () => undefined;
  const isReady = new Promise<void>((resolve) => (ready = resolve));
  const report = (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk);
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (!line.startsWith("{")) continue;
        const message = JSON.parse(line) as { ready?: string; report?: ChildReport };
        if (message.ready) ready();
        if (message.report) return message.report;
      }
    }
    throw new Error(`${childRole} child exited without a report`);
  })();
  return isReady.then(() => ({ process: child, report }));
}

function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

async function runParent(): Promise<void> {
  const sessions = Number(process.env.BENCH_SESSIONS ?? 200);
  const turns = Number(process.env.BENCH_TURNS ?? 5);
  const thinkMs = Number(process.env.BENCH_THINK_MS ?? 200);
  const idleSeconds = Number(process.env.BENCH_IDLE_SECONDS ?? 20);
  const label = process.env.BENCH_LABEL ?? "run";
  const shared = await acquireSharedTestDatabase(`orchestrator-bench-${label}`);
  if (!shared) throw new Error("Real PostgreSQL required (OPENGENI_TEST_PG_URL)");
  const admin = postgres(shared.adminUrl, { max: 2, prepare: false, onnotice: () => {} });
  const taskQueue = `bench-${crypto.randomUUID()}`;
  const children: Child[] = [];
  try {
    const [ext] = await admin<{ ok: boolean }[]>`
      select exists (select 1 from pg_available_extensions where name = 'pg_stat_statements') as ok`;
    if (!ext?.ok) throw new Error("pg_stat_statements is not available");
    await admin`create extension if not exists pg_stat_statements`;
    await admin`select pg_stat_statements_reset()`.catch(() => {
      throw new Error("pg_stat_statements must be in shared_preload_libraries");
    });
    await admin.unsafe(`create table ${WORK_TABLE} (
      session_id uuid primary key, pending int not null default 0, done int not null default 0)`);
    await admin.unsafe(`grant all on ${WORK_TABLE} to opengeni_app`);
    const [{ app_oid: appOid } = { app_oid: 0 }] = await admin<{ app_oid: number }[]>`
      select oid::int as app_oid from pg_roles where rolname = 'opengeni_app'`;
    const app = createDb(shared.appUrl, { max: 20 });
    const env = { BENCH_APP_URL: shared.appUrl, BENCH_TASK_QUEUE: taskQueue };

    /** The engine's statements (app role, bench table excluded) since the last reset. */
    const engineStats = async () => {
      const [row] = await admin<
        {
          calls: number;
          wal: number;
          hits: number;
          locked: number;
          notifies: number;
        }[]
      >`
        select coalesce(sum(calls), 0)::float8 as calls,
          coalesce(sum(wal_bytes), 0)::float8 as wal,
          coalesce(sum(shared_blks_hit), 0)::float8 as hits,
          coalesce(sum(rows) filter (where query ~* '^\\s*(with\\b.*)?(update|delete|insert)\\b'
            or query ~* 'for (no key )?(update|share)'), 0)::float8 as locked,
          coalesce(sum(calls) filter (where query ilike '%pg_notify%'), 0)::float8 as notifies
        from pg_stat_statements
        where userid = ${appOid} and dbid = (select oid from pg_database where datname = current_database())
          and query not ilike ${`%${WORK_TABLE}%`}`;
      return row!;
    };
    const idleRate = async () => {
      await Bun.sleep(3_000);
      await admin`select pg_stat_statements_reset()`;
      await Bun.sleep(idleSeconds * 1000);
      return (await engineStats()).calls / idleSeconds;
    };
    /** Rows written to the engine's tables (orchestrator_*, scheduled_task_orchestration*, pg-boss). */
    const tableWrites = async () => {
      // Backends flush their table statistics about once a second.
      await Bun.sleep(1_500);
      await admin`select pg_stat_clear_snapshot()`;
      const [row] = await admin<{ writes: number }[]>`
        select coalesce(sum(n_tup_ins + n_tup_upd + n_tup_del), 0)::float8 as writes
        from pg_stat_user_tables
        where (relname like 'orchestrator\\_%' and relname <> ${WORK_TABLE})
          or relname like 'scheduled\\_task\\_orchestration%'
          or schemaname like '%boss%'`;
      return row!.writes;
    };

    // Idle: the turn process alone, then with the control process.
    children.push(await spawnChild("turn", env));
    const idleTurn = await idleRate();
    children.push(await spawnChild("control", env));
    const idleBoth = await idleRate();

    // Load: the API's side in this process.
    const ids = Array.from({ length: sessions }, () => crypto.randomUUID());
    await admin.unsafe(`insert into ${WORK_TABLE} (session_id) select unnest($1::uuid[])`, [
      ids,
    ] as never);
    let notifications = 0;
    const listener = postgres(shared.appUrl, { max: 1, onnotice: () => {} });
    for (const channel of ORCHESTRATOR_CHANNELS) {
      await listener.listen(channel, () => {
        notifications += 1;
      });
    }
    const accountId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const [{ lsn: walStart } = { lsn: "0/0" }] = await admin<{ lsn: string }[]>`
      select pg_current_wal_lsn()::text as lsn`;
    await admin`select pg_stat_statements_reset()`;
    const writesStart = await tableWrites();
    notifications = 0;
    const startedAt = performance.now();
    const done = new Map<string, number>();
    const poller = setInterval(() => {
      void admin<{ session_id: string; done: number }[]>`
        select session_id::text, done from ${admin(WORK_TABLE)}`.then((rows) => {
        for (const row of rows) done.set(row.session_id, row.done);
      });
    }, 25);
    await Promise.all(
      ids.map(async (sessionId, index) => {
        await Bun.sleep((index * thinkMs) / sessions);
        for (let turn = 1; turn <= turns; turn += 1) {
          await admin.unsafe(
            `update ${WORK_TABLE} set pending = pending + 1 where session_id = $1`,
            [sessionId],
          );
          await signalOrchestratorSession(app.db, {
            sessionId,
            accountId,
            workspaceId,
            workflowId: `session-${sessionId}`,
            taskQueue,
            kind: "userMessage",
            start: true,
          });
          while ((done.get(sessionId) ?? 0) < turn) await Bun.sleep(10);
          await Bun.sleep(thinkMs * (0.5 + Math.random()));
        }
      }),
    );
    clearInterval(poller);
    const elapsedMs = performance.now() - startedAt;
    const load = await engineStats();
    const topStatements = await admin<{ query: string; calls: number; wal: number }[]>`
      select left(regexp_replace(query, '\\s+', ' ', 'g'), 90) as query,
        sum(calls)::float8 as calls, coalesce(sum(wal_bytes), 0)::float8 as wal
      from pg_stat_statements
      where userid = ${appOid} and dbid = (select oid from pg_database where datname = current_database())
        and query not ilike ${`%${WORK_TABLE}%`}
      group by 1 order by 2 desc limit 12`;
    const writes = (await tableWrites()) - writesStart;
    const [{ wal: walTotal } = { wal: 0 }] = await admin<{ wal: number }[]>`
      select pg_wal_lsn_diff(pg_current_wal_lsn(), ${walStart}::pg_lsn)::float8 as wal`;
    const [{ peak } = { peak: 0 }] = await admin<{ peak: number }[]>`
      select count(*)::int as peak from pg_stat_activity
      where datname = current_database() and usename = 'opengeni_app'`;
    await listener.end();
    await app.close();

    for (const child of children) child.process.kill("SIGTERM");
    const reports = await Promise.all(children.map((child) => child.report));
    const completed = sessions * turns;
    const per = (value: number) => Math.round((value / completed) * 100) / 100;
    const stage = (name: string) => {
      const values = reports.flatMap((report) => report.stages[name] ?? []);
      const round = (value: number | null) => (value === null ? null : Math.round(value * 10) / 10);
      return {
        count: values.length,
        p50: round(percentile(values, 50)),
        p95: round(percentile(values, 95)),
        p99: round(percentile(values, 99)),
      };
    };
    const result = {
      label,
      sessions,
      turns: completed,
      turnMs: Number(process.env.BENCH_TURN_MS ?? 50),
      thinkMs,
      cpus: availableParallelism(),
      elapsedSeconds: Math.round(elapsedMs / 100) / 10,
      perTurn: {
        statements: per(load.calls),
        walBytes: Math.round(load.wal / completed),
        walBytesAllSources: Math.round(walTotal / completed),
        bufferHits: per(load.hits),
        rowsLocked: per(load.locked),
        rowsWritten: per(writes),
        notifyStatements: per(load.notifies),
        notificationsReceived: per(notifications),
      },
      connections: {
        ...Object.fromEntries(
          reports.map((report) => [report.role, { pool: report.connectionsOpened, listen: 1 }]),
        ),
        appRoleBackendsAtEnd: peak,
      },
      idleStatementsPerSecond: {
        turn: Math.round(idleTurn * 100) / 100,
        control: Math.round((idleBoth - idleTurn) * 100) / 100,
      },
      stagesMs: {
        wake_to_loop: stage("wake_to_loop"),
        dispatch_to_start: stage("dispatch_to_start"),
        settle_to_loop: stage("settle_to_loop"),
      },
      topStatementsPerTurn: topStatements.map((row) => ({
        calls: per(row.calls),
        walBytes: Math.round(row.wal / completed),
        query: row.query,
      })),
    };
    console.log(JSON.stringify(result, null, 2));
    if (process.env.BENCH_JSON) await Bun.write(process.env.BENCH_JSON, JSON.stringify(result));
  } finally {
    for (const child of children) child.process.kill("SIGTERM");
    await admin.end();
    await shared.release();
  }
}
