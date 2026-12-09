import { ORCHESTRATOR_TURN_ACTIVITY } from "@opengeni/core";
import { Context } from "@temporalio/activity";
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
import { sweepOrchestratorTurnDispatches } from "@opengeni/orchestrator/testing";
import { orchestratorEnginePoolMax } from "../../apps/worker/src/orchestrator/runtime";
import { runSessionLoop } from "../../apps/worker/src/orchestrator/session-loop";
import { turnTaskQueue } from "../../apps/worker/src/workflows/activities";

// Side-by-side benchmark and fault scenarios of the session engines
// (docs/dbos-session-spike.md): BENCH_ENGINE=ours runs the Postgres
// coordinator and turn runner of 1b32dc6; BENCH_ENGINE=dbos runs the same
// `runSessionLoop` on DBOS Transact 5.7.0 (packages/orchestrator/src/dbos).
// Both use the same stand-in activities: a session's work is a row in
// spike_bench_work; a turn claims its message under its attempt id, calls the
// fake model server in this process (counted per message) and commits its
// reply only while its attempt is still the session's current one (the
// product's attempt fence). Control and turn workers are child processes; a
// turn worker can be routed through a TCP proxy here that black-holes its
// PostgreSQL traffic (a network cut: bytes are held, as TCP retransmits, and
// delivered when the cut heals).
//
//   BENCH_ENGINE=ours|dbos BENCH_SCENARIO=load|parked|cancel|kill|netcut|falserecovery
//   load: BENCH_SESSIONS BENCH_TURNS BENCH_TURN_MS BENCH_THINK_MS BENCH_IDLE_SECONDS
//   parked: BENCH_SESSIONS BENCH_EXPIRY_S BENCH_SPREAD_S BENCH_WINDOW_S BENCH_WAKE_N
//   netcut: BENCH_CUT=short|long|zombie
//   DBOS knobs: BENCH_QUEUE_POLL_MS (1000) BENCH_RECV_POLL_MS (10000)
//     BENCH_TURN_RECOVERY=lost|rerun BENCH_SELF_FENCE=1
//   BENCH_LEASE_MS (15000): turn lease (ours) = executor timeout (DBOS).

const role = process.env.BENCH_ROLE;
const ENGINE = (process.env.BENCH_ENGINE ?? "ours") as "ours" | "dbos";
const WORK = "spike_bench_work";
const LEASE_MS = Number(process.env.BENCH_LEASE_MS ?? 15_000);
const TURN_SLOTS = Number(process.env.BENCH_TURN_SLOTS ?? 512);
const MAX_LOOPS = Number(process.env.BENCH_MAX_LOOPS ?? 10_000);

type Ev = { kind: string; worker: string; at: number; [key: string]: unknown };
type ChildReport = {
  role: string;
  worker: string;
  stages: Record<string, number[]>;
  stats?: unknown;
};

// ---------------------------------------------------------------------------
// Child: a control or turn worker of either engine.

async function runChild(childRole: "control" | "turn"): Promise<void> {
  const appUrl = process.env.BENCH_PG_URL ?? process.env.BENCH_APP_URL!;
  const adminUrl = process.env.BENCH_ADMIN_URL!;
  const taskQueue = process.env.BENCH_TASK_QUEUE!;
  const sink = process.env.BENCH_SINK_URL!;
  const worker = process.env.BENCH_WORKER ?? childRole;
  const post = (body: Record<string, unknown>) =>
    fetch(`${sink}/event`, {
      method: "POST",
      body: JSON.stringify({ ...body, worker, at: Date.now() }),
    }).catch(() => undefined);
  const work = postgres(appUrl, { max: 4, prepare: false, onnotice: () => {} });
  const stages: Record<string, number[]> = {};
  const observability = {
    observeHistogram: (input: { labels?: Record<string, string>; value: number }) => {
      const stage = input.labels?.stage;
      if (stage) (stages[stage] ??= []).push(input.value * 1000);
    },
  };
  const activities = {
    peekSessionWork: async (input: { sessionId: string }) => {
      void post({ kind: "peek", sessionId: input.sessionId });
      const [row] = await work<{ pending: number; wait_until: Date | null }[]>`
        select pending, wait_until from ${work(WORK)} where session_id = ${input.sessionId}`;
      if ((row?.pending ?? 0) > 0) return { kind: "runnable" };
      if (row?.wait_until) {
        return {
          kind: "approval-wait",
          humanInputRequestId: `hir-${input.sessionId}`,
          expiresAt: row.wait_until.toISOString(),
        };
      }
      return { kind: "idle" };
    },
    expireSessionHumanInput: async (input: { sessionId: string }) => {
      void post({ kind: "expired", sessionId: input.sessionId });
      await work`update ${work(WORK)} set wait_until = null where session_id = ${input.sessionId}`;
      return { action: "expired" };
    },
    settleSessionInterruptions: async (input: { sessionId: string }) => {
      const rows = await work`
        update ${work(WORK)} set interrupt = false, pending = 0
        where session_id = ${input.sessionId} and interrupt returning 1`;
      void post({ kind: "settle", sessionId: input.sessionId, paused: rows.length > 0 });
      return rows.length > 0 ? { action: "paused" } : { action: "stale" };
    },
    recoverDispatch: async (input: { sessionId: string; attemptId: string }) => {
      void post({
        kind: "recoverDispatch",
        sessionId: input.sessionId,
        attemptId: input.attemptId,
      });
      return { action: "retry" };
    },
    readAppliedSessionInterruption: async () => ({ applied: null }),
    markSessionIdle: async () => undefined,
    failSessionAttempt: async (input: { sessionId: string }) => {
      void post({ kind: "failAttempt", sessionId: input.sessionId });
      return { action: "stop" };
    },
    enqueueGoalRetryWake: async () => undefined,
    maybeContinueGoal: async () => ({ action: "none" }),
    getCodexCapacityWait: async () => null,
    reconcileCodexCapacityWait: async () => ({ action: "stale" }),
    reconcileSessionAttemptQuiescence: async () => ({ action: "stale" }),
    reserveScheduledTaskStartSlot: async () => ({ delayMs: 0 }),
  };
  const runAgentTurn = async (input: { sessionId: string; attemptId: string }) => {
    const signal = Context.current().cancellationSignal;
    const [claim] = await work<{ seq: number; turn_ms: number }[]>`
      update ${work(WORK)} set attempt = ${input.attemptId}
      where session_id = ${input.sessionId} and pending > 0
      returning done + 1 as seq, turn_ms`;
    if (!claim) {
      void post({ kind: "noop", sessionId: input.sessionId, attemptId: input.attemptId });
      return { status: "idle", turnId: crypto.randomUUID(), attemptId: input.attemptId };
    }
    const seq = claim.seq;
    void post({ kind: "start", sessionId: input.sessionId, attemptId: input.attemptId, seq });
    const onAbort = () =>
      void post({ kind: "aborted", sessionId: input.sessionId, attemptId: input.attemptId, seq });
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      await fetch(`${sink}/model`, {
        method: "POST",
        body: JSON.stringify({
          sessionId: input.sessionId,
          attemptId: input.attemptId,
          seq,
          worker,
          ms: claim.turn_ms,
        }),
        signal,
      });
      const rows = await work`
        update ${work(WORK)} set replies = replies + 1, done = greatest(done, ${seq}),
          pending = greatest(pending - 1, 0)
        where session_id = ${input.sessionId} and attempt = ${input.attemptId} returning 1`;
      void post({
        kind: "end",
        sessionId: input.sessionId,
        attemptId: input.attemptId,
        seq,
        committed: rows.length > 0,
      });
      return { status: "idle", turnId: crypto.randomUUID(), attemptId: input.attemptId };
    } catch (error) {
      void post({
        kind: "end",
        sessionId: input.sessionId,
        attemptId: input.attemptId,
        seq,
        committed: false,
        error: String(error),
      });
      throw signal.aborted ? signal.reason : error;
    } finally {
      signal.removeEventListener("abort", onAbort);
    }
  };

  let stop: () => Promise<void>;
  let executorId = "";
  let stats: () => unknown = () => undefined;
  if (ENGINE === "ours") {
    const client = createDb(appUrl, { max: orchestratorEnginePoolMax(testSettings(), childRole) });
    const notifications = createOrchestratorNotificationSource(appUrl);
    if (childRole === "control") {
      const coordinator = new PostgresSessionCoordinator({
        db: client.db,
        taskQueue,
        notifications,
        observability,
        wakeOutboxPump: false,
        turnLeaseMs: LEASE_MS,
        workflow: runSessionLoop,
        activities: activities as never,
      } as never);
      coordinator.start();
      stop = () => coordinator.shutdown();
    } else {
      const runner = new PostgresTurnRunner({
        turn: ORCHESTRATOR_TURN_ACTIVITY,
        db: client.db,
        taskQueue: turnTaskQueue(taskQueue),
        notifications,
        observability,
        leaseMs: LEASE_MS,
        renewEveryMs: Math.floor(LEASE_MS / 3),
        admission: fixedTurnAdmission(TURN_SLOTS),
        activities: { runAgentTurn } as never,
      });
      runner.start();
      stop = () => runner.shutdown();
    }
    const prior = stop;
    stop = async () => {
      await prior();
      await notifications.close();
      await client.close();
    };
  } else {
    const { DbosSessionEngine, dbosSessionQueue, dbosTurnQueue, recoverDbosExecutors } =
      await import("@opengeni/orchestrator/dbos");
    const client = createDb(appUrl, { max: 4 });
    executorId = `bench-${worker}-${process.pid}`;
    const engine = new DbosSessionEngine({
      appUrl,
      adminUrl,
      db: client.db,
      executorId,
      roles: [childRole],
      poolSize: Number(process.env.BENCH_DBOS_POOL ?? 10),
      queuePollMs: Number(process.env.BENCH_QUEUE_POLL_MS ?? 1000),
      recvPollMs: Number(process.env.BENCH_RECV_POLL_MS ?? 10_000),
      listenQueues: [
        childRole === "control" ? dbosSessionQueue(taskQueue) : dbosTurnQueue(taskQueue),
      ],
      heartbeatEveryMs: Math.floor(LEASE_MS / 3),
      executorTimeoutMs: LEASE_MS,
      turnRecovery: (process.env.BENCH_TURN_RECOVERY ?? "lost") as "lost" | "rerun",
      selfFence: process.env.BENCH_SELF_FENCE === "1",
      warn: (message, fields) =>
        console.error(`[${worker}] ${message}`, JSON.stringify(fields ?? {})),
    });
    await engine.register({
      taskQueue,
      workflow: runSessionLoop as never,
      activities: activities as never,
      turn: runAgentTurn as never,
      turnSlots: TURN_SLOTS,
      maxConcurrentLoops: MAX_LOOPS,
    });
    await engine.launch();
    stats = () => engine.stats;
    if (childRole === "control") {
      // A false recovery: declare a live executor dead (BENCH_FALSE_RECOVER carries its id).
      process.on("SIGUSR2", () => {
        const target = require("node:fs")
          .readFileSync(process.env.BENCH_FALSE_RECOVER_FILE!, "utf8")
          .trim();
        void recoverDbosExecutors([target]).then((count) =>
          post({ kind: "falseRecovered", executorId: target, workflows: count }),
        );
      });
    }
    stop = async () => {
      await engine.shutdown();
      await client.close();
    };
  }
  if (process.env.BENCH_MEM === "1") {
    setInterval(() => {
      Bun.gc(true);
      const memory = process.memoryUsage();
      void post({ kind: "mem", rss: memory.rss, heap: memory.heapUsed });
    }, 5_000);
  }
  process.stdout.write(
    `@@BENCH ${JSON.stringify({ ready: childRole, executorId, pid: process.pid })}\n`,
  );
  await new Promise<void>((resolve) => process.on("SIGTERM", () => resolve()));
  await stop();
  await work.end();
  const report: ChildReport = { role: childRole, worker, stages, stats: stats() };
  process.stdout.write(`@@BENCH ${JSON.stringify({ report })}\n`);
  process.exit(0);
}

// ---------------------------------------------------------------------------
// Parent: the API, the fake model server, the proxy and the measurements.

type Child = {
  worker: string;
  pid: number;
  executorId: string;
  process: Bun.Subprocess<"ignore", "pipe", "inherit">;
  report: Promise<ChildReport | null>;
};

function spawnChild(
  childRole: "control" | "turn",
  worker: string,
  env: Record<string, string>,
): Promise<Child> {
  const child = Bun.spawn(["bun", import.meta.path], {
    env: { ...process.env, ...env, BENCH_ROLE: childRole, BENCH_WORKER: worker },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "inherit",
  });
  let ready: (value: { executorId: string; pid: number }) => void = () => undefined;
  const isReady = new Promise<{ executorId: string; pid: number }>((resolve) => (ready = resolve));
  const report = (async () => {
    const decoder = new TextDecoder();
    let buffered = "";
    for await (const chunk of child.stdout) {
      buffered += decoder.decode(chunk);
      let newline: number;
      while ((newline = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, newline);
        buffered = buffered.slice(newline + 1);
        if (!line.startsWith("@@BENCH ")) continue;
        const message = JSON.parse(line.slice(8)) as {
          ready?: string;
          executorId: string;
          pid: number;
          report?: ChildReport;
        };
        if (message.ready) ready(message);
        if (message.report) return message.report;
      }
    }
    return null;
  })();
  return isReady.then((info) => ({
    worker,
    pid: info.pid,
    executorId: info.executorId,
    process: child,
    report,
  }));
}

function pct(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return (
    Math.round(sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]! * 10) /
    10
  );
}
const dist = (values: number[]) => ({
  n: values.length,
  p50: pct(values, 50),
  p95: pct(values, 95),
  max: pct(values, 100),
});

/** A TCP proxy to PostgreSQL that can hold all bytes (a black-holed network) until healed. */
function startProxy(target: { host: string; port: number }) {
  type Pipe = {
    client: Bun.Socket<Pipe>;
    upstream?: Bun.Socket<Pipe>;
    toUp: Uint8Array[];
    toClient: Uint8Array[];
  };
  let cut = false;
  const pipes = new Set<Pipe>();
  const flush = (pipe: Pipe) => {
    if (cut) return;
    if (pipe.upstream) for (const chunk of pipe.toUp.splice(0)) pipe.upstream.write(chunk);
    for (const chunk of pipe.toClient.splice(0)) pipe.client.write(chunk);
  };
  const server = Bun.listen<Pipe>({
    hostname: "127.0.0.1",
    port: 0,
    socket: {
      open(client) {
        const pipe: Pipe = { client, toUp: [], toClient: [] };
        client.data = pipe;
        pipes.add(pipe);
        void Bun.connect<Pipe>({
          hostname: target.host,
          port: target.port,
          data: pipe,
          socket: {
            open(upstream) {
              pipe.upstream = upstream;
              flush(pipe);
            },
            data(_upstream, chunk) {
              pipe.toClient.push(new Uint8Array(chunk));
              flush(pipe);
            },
            close() {
              pipe.client.end();
            },
            error() {},
          },
        });
      },
      data(client, chunk) {
        client.data.toUp.push(new Uint8Array(chunk));
        flush(client.data);
      },
      close(client) {
        client.data.upstream?.end();
        pipes.delete(client.data);
      },
      error() {},
    },
  });
  return {
    port: server.port,
    setCut(value: boolean) {
      cut = value;
      if (!value) for (const pipe of pipes) flush(pipe);
    },
    stop() {
      server.stop(true);
    },
  };
}

/** Established PostgreSQL client sockets per process (ss). */
function connectionsByPid(ports: number[]): Map<number, number> {
  const out = Bun.spawnSync(["ss", "-tnpH", "state", "established"]).stdout.toString();
  const counts = new Map<number, number>();
  for (const line of out.split("\n")) {
    const fields = line.trim().split(/\s+/);
    const peer = fields[3] ?? "";
    if (!ports.some((port) => peer.endsWith(`:${port}`))) continue;
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(match[1]);
      counts.set(pid, (counts.get(pid) ?? 0) + 1);
    }
  }
  return counts;
}

async function runParent(): Promise<void> {
  const scenario = process.env.BENCH_SCENARIO ?? "load";
  const label = process.env.BENCH_LABEL ?? `${ENGINE}-${scenario}`;
  const shared = await acquireSharedTestDatabase(`spike-${label}`.slice(0, 40));
  if (!shared) throw new Error("Real PostgreSQL required (OPENGENI_TEST_PG_URL)");
  const admin = postgres(shared.adminUrl, { max: 2, prepare: false, onnotice: () => {} });
  const taskQueue = `bench-${crypto.randomUUID().slice(0, 8)}`;
  const children: Child[] = [];
  const events: Ev[] = [];
  const modelCalls: Array<{
    sessionId: string;
    attemptId: string;
    seq: number;
    worker: string;
    at: number;
  }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const body = (await request.json()) as Record<string, unknown>;
      if (url.pathname === "/event") {
        events.push(body as Ev);
        return new Response("ok");
      }
      modelCalls.push({ ...(body as never), at: Date.now() });
      await Bun.sleep(Number(body.ms ?? 0));
      return new Response(JSON.stringify({ text: "reply" }));
    },
  });
  const pgUrl = new URL(shared.appUrl);
  const pgPort = Number(pgUrl.port || 5432);
  let proxy: ReturnType<typeof startProxy> | null = null;
  const falseRecoverFile = `/tmp/spike/false-recover-${process.pid}`;
  const env: Record<string, string> = {
    BENCH_APP_URL: shared.appUrl,
    BENCH_ADMIN_URL: shared.adminUrl,
    BENCH_TASK_QUEUE: taskQueue,
    BENCH_SINK_URL: `http://127.0.0.1:${server.port}`,
    BENCH_FALSE_RECOVER_FILE: falseRecoverFile,
  };
  let dbosSignaller: {
    signal: (db: never, input: never) => Promise<unknown>;
    close: () => Promise<void>;
  } | null = null;
  const result: Record<string, unknown> = { engine: ENGINE, scenario, label, leaseMs: LEASE_MS };
  try {
    await admin`create extension if not exists pg_stat_statements`;
    await admin.unsafe(`create table ${WORK} (
      session_id uuid primary key, pending int not null default 0, done int not null default 0,
      replies int not null default 0, turn_ms int not null default 50, attempt text,
      wait_until timestamptz, interrupt boolean not null default false)`);
    await admin.unsafe(`grant all on ${WORK} to opengeni_app`);
    const [{ app_oid: appOid } = { app_oid: 0 }] = await admin<{ app_oid: number }[]>`
      select oid::int as app_oid from pg_roles where rolname = 'opengeni_app'`;
    const app = createDb(shared.appUrl, { max: 20 });
    if (ENGINE === "dbos") {
      // Create the DBOS schema before any client.
      const { createDbosSignaller, migrateDbosSchema } =
        await import("@opengeni/orchestrator/dbos");
      await migrateDbosSchema(shared.adminUrl);
      dbosSignaller = (await createDbosSignaller({ appUrl: shared.appUrl })) as never;
    }
    const accountId = crypto.randomUUID();
    const workspaceId = crypto.randomUUID();
    const signal = async (
      sessionId: string,
      kind: "userMessage" | "approvalDecision" | "sessionControl",
    ) => {
      const input = {
        sessionId,
        accountId,
        workspaceId,
        workflowId: `session-${sessionId}`,
        taskQueue,
        kind,
        start: true,
      };
      if (dbosSignaller) await dbosSignaller.signal(app.db as never, input as never);
      else await signalOrchestratorSession(app.db, input);
    };

    const engineStats = async () => {
      const [row] = await admin<{ calls: number; wal: number; locked: number; notifies: number }[]>`
        select coalesce(sum(calls), 0)::float8 as calls, coalesce(sum(wal_bytes), 0)::float8 as wal,
          coalesce(sum(rows) filter (where query ~* '^\\s*(with\\b.*)?(update|delete|insert)\\b'
            or query ~* 'for (no key )?(update|share)'), 0)::float8 as locked,
          coalesce(sum(calls) filter (where query ilike '%pg_notify%'), 0)::float8 as notifies
        from pg_stat_statements
        where userid = ${appOid} and dbid = (select oid from pg_database where datname = current_database())
          and query not ilike ${`%${WORK}%`}`;
      return row!;
    };
    const topStatements = (limit: number) => admin<{ query: string; calls: number; wal: number }[]>`
      select left(regexp_replace(query, '\\s+', ' ', 'g'), 100) as query,
        sum(calls)::float8 as calls, coalesce(sum(wal_bytes), 0)::float8 as wal
      from pg_stat_statements
      where userid = ${appOid} and dbid = (select oid from pg_database where datname = current_database())
        and query not ilike ${`%${WORK}%`}
      group by 1 order by 2 desc limit ${limit}`;
    const tableWrites = async () => {
      await Bun.sleep(1_500);
      await admin`select pg_stat_clear_snapshot()`;
      const [row] = await admin<{ writes: number }[]>`
        select coalesce(sum(n_tup_ins + n_tup_upd + n_tup_del), 0)::float8 as writes
        from pg_stat_user_tables
        where relname like 'orchestrator\\_%' or schemaname = 'dbos' or relname = 'dbos_spike_executors'`;
      return row!.writes;
    };
    const walLsn = async () =>
      (await admin<{ lsn: string }[]>`select pg_current_wal_lsn()::text as lsn`)[0]!.lsn;
    const walSince = async (lsn: string) =>
      (
        await admin<
          { wal: number }[]
        >`select pg_wal_lsn_diff(pg_current_wal_lsn(), ${lsn}::pg_lsn)::float8 as wal`
      )[0]!.wal;
    const window = async (seconds: number) => {
      await admin`select pg_stat_statements_reset()`;
      const writes0 = await tableWrites();
      const lsn = await walLsn();
      await Bun.sleep(seconds * 1000);
      const stats = await engineStats();
      const top = await topStatements(8);
      return {
        seconds,
        ...stats,
        rowsWritten: (await tableWrites()) - writes0,
        walAll: await walSince(lsn),
        top,
      };
    };
    const addSessions = async (
      ids: string[],
      fields: { pending?: number; turnMs?: number; waitUntil?: (i: number) => Date | null },
    ) => {
      for (let i = 0; i < ids.length; i += 1000) {
        const chunk = ids.slice(i, i + 1000);
        await admin.unsafe(
          `insert into ${WORK} (session_id, pending, turn_ms, wait_until)
           select s, $2, $3, w from unnest($1::uuid[], $4::timestamptz[]) as t(s, w)`,
          [
            chunk,
            fields.pending ?? 0,
            fields.turnMs ?? 50,
            chunk.map((_, j) => fields.waitUntil?.(i + j)?.toISOString() ?? null),
          ] as never,
        );
      }
    };
    const waitFor = async (
      predicate: () => boolean | Promise<boolean>,
      timeoutMs: number,
      what: string,
    ) => {
      const deadline = Date.now() + timeoutMs;
      while (!(await predicate())) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
        await Bun.sleep(25);
      }
    };
    const byKind = (kind: string) => events.filter((event) => event.kind === kind);
    const lastMem = (worker: string) =>
      byKind("mem")
        .filter((event) => event.worker === worker)
        .at(-1) as (Ev & { rss: number; heap: number }) | undefined;
    const connections = () => {
      const counts = connectionsByPid([pgPort, ...(proxy ? [proxy.port] : [])]);
      return Object.fromEntries(
        children.map((child) => [child.worker, counts.get(child.pid) ?? 0]),
      );
    };
    const perMessage = async (ids: string[]) => {
      const rows = await admin<{ session_id: string; replies: number; done: number }[]>`
        select session_id::text, replies, done from ${admin(WORK)} where session_id = any(${ids}::uuid[])`;
      const calls = (id: string) => modelCalls.filter((call) => call.sessionId === id).length;
      return rows.map((row) => ({
        session: row.session_id.slice(0, 8),
        messages: 1,
        modelCalls: calls(row.session_id),
        replies: row.replies,
        attempts: new Set(
          modelCalls.filter((c) => c.sessionId === row.session_id).map((c) => c.attemptId),
        ).size,
      }));
    };

    if (scenario === "load") {
      const sessions = Number(process.env.BENCH_SESSIONS ?? 200);
      const turns = Number(process.env.BENCH_TURNS ?? 5);
      const thinkMs = Number(process.env.BENCH_THINK_MS ?? 200);
      const idleSeconds = Number(process.env.BENCH_IDLE_SECONDS ?? 20);
      children.push(await spawnChild("turn", "turn", env));
      await Bun.sleep(3_000);
      const idleTurn = await window(idleSeconds);
      children.push(await spawnChild("control", "control", { ...env, BENCH_MEM: "1" }));
      await Bun.sleep(3_000);
      const idleBoth = await window(idleSeconds);
      const ids = Array.from({ length: sessions }, () => crypto.randomUUID());
      await addSessions(ids, { turnMs: Number(process.env.BENCH_TURN_MS ?? 50) });
      await admin`select pg_stat_statements_reset()`;
      const writes0 = await tableWrites();
      const lsn = await walLsn();
      const signalled = new Map<string, number>();
      const doneCount = new Map<string, number>();
      const poller = setInterval(() => {
        void admin<
          { session_id: string; done: number }[]
        >`select session_id::text, done from ${admin(WORK)}`.then((rows) =>
          rows.forEach((row) => doneCount.set(row.session_id, row.done)),
        );
      }, 20);
      const startedAt = performance.now();
      await Promise.all(
        ids.map(async (sessionId, index) => {
          await Bun.sleep((index * thinkMs) / sessions);
          for (let turn = 1; turn <= turns; turn += 1) {
            await admin.unsafe(`update ${WORK} set pending = pending + 1 where session_id = $1`, [
              sessionId,
            ]);
            signalled.set(`${sessionId}:${turn}`, Date.now());
            await signal(sessionId, "userMessage");
            while ((doneCount.get(sessionId) ?? 0) < turn) await Bun.sleep(10);
            await Bun.sleep(thinkMs * (0.5 + Math.random()));
          }
        }),
      );
      clearInterval(poller);
      const elapsedMs = performance.now() - startedAt;
      const load = await engineStats();
      const top = await topStatements(14);
      const writes = (await tableWrites()) - writes0;
      const walAll = await walSince(lsn);
      const completed = sessions * turns;
      const per = (value: number) => Math.round((value / completed) * 100) / 100;
      const msgToStart = byKind("start").map(
        (event) => event.at - signalled.get(`${event.sessionId}:${event.seq}`)!,
      );
      const peeks = byKind("peek");
      const settleToLoop = byKind("end").flatMap((end) => {
        const next = peeks.find((peek) => peek.sessionId === end.sessionId && peek.at >= end.at);
        return next ? [next.at - end.at] : [];
      });
      await Bun.sleep(6_000);
      const idleAfter = await window(idleSeconds);
      Object.assign(result, {
        sessions,
        turns: completed,
        elapsedSeconds: Math.round(elapsedMs / 100) / 10,
        perTurn: {
          statements: per(load.calls),
          walBytes: Math.round(load.wal / completed),
          walBytesAllSources: Math.round(walAll / completed),
          rowsLocked: per(load.locked),
          rowsWritten: per(writes),
          notifyStatements: per(load.notifies),
        },
        latencyMs: { msgToTurnStart: dist(msgToStart), turnEndToLoop: dist(settleToLoop) },
        idleStatementsPerSecond: {
          turnOnly: Math.round((idleTurn.calls / idleSeconds) * 100) / 100,
          turnAndControl: Math.round((idleBoth.calls / idleSeconds) * 100) / 100,
          afterLoad: Math.round((idleAfter.calls / idleSeconds) * 100) / 100,
        },
        idleWalBytesPerSecond: Math.round(idleAfter.wal / idleSeconds),
        idleTop: idleAfter.top.map((row) => ({
          perSecond: Math.round((row.calls / idleSeconds) * 100) / 100,
          query: row.query,
        })),
        connections: connections(),
        topStatementsPerTurn: top.map((row) => ({
          calls: per(row.calls),
          walBytes: Math.round(row.wal / completed),
          query: row.query,
        })),
      });
    } else if (scenario === "parked") {
      const sessions = Number(process.env.BENCH_SESSIONS ?? 1000);
      const expiryS = Number(process.env.BENCH_EXPIRY_S ?? 150);
      const spreadS = Number(process.env.BENCH_SPREAD_S ?? 20);
      const windowS = Number(process.env.BENCH_WINDOW_S ?? 30);
      // A short expiry measures in-memory timers only (no parked window, no wakes).
      const short = expiryS < 60;
      const wakeN = short ? 0 : Math.min(Number(process.env.BENCH_WAKE_N ?? 50), sessions);
      children.push(await spawnChild("turn", "turn", env));
      children.push(await spawnChild("control", "control", { ...env, BENCH_MEM: "1" }));
      await waitFor(() => lastMem("control") !== undefined, 20_000, "baseline memory");
      await Bun.sleep(6_000);
      const memBefore = lastMem("control")!;
      const connBefore = connections();
      const ids = Array.from({ length: sessions }, () => crypto.randomUUID());
      const base = Date.now() + expiryS * 1000;
      const expiresAt = new Map(
        ids.map((id, i) => [id, base + Math.floor((i * spreadS * 1000) / sessions)]),
      );
      await addSessions(ids, { waitUntil: (i) => new Date(expiresAt.get(ids[i]!)!) });
      const parkStart = Date.now();
      for (let i = 0; i < ids.length; i += 50) {
        await Promise.all(ids.slice(i, i + 50).map((id) => signal(id, "userMessage")));
      }
      await waitFor(
        () => new Set(byKind("peek").map((e) => e.sessionId)).size >= sessions,
        120_000,
        "all parked",
      );
      const parkedInMs = Date.now() - parkStart;
      // Let ours park (its long waits release the loop after parkAfterMs = 60 s).
      const settleMs = short ? 0 : Math.max(0, parkStart + 75_000 - Date.now());
      await Bun.sleep(settleMs);
      const parked = await window(short ? 1 : windowS);
      await Bun.sleep(6_000);
      const memParked = lastMem("control")!;
      const connParked = connections();
      // Wake latency of parked sessions (approval decision).
      const wakeIds = ids.slice(0, wakeN);
      await admin`update ${admin(WORK)} set wait_until = null where session_id = any(${wakeIds}::uuid[])`;
      const wakeAt = new Map<string, number>();
      for (const id of wakeIds) {
        wakeAt.set(id, Date.now());
        await signal(id, "approvalDecision");
        await Bun.sleep(20);
      }
      if (wakeN > 0)
        await waitFor(
          () =>
            wakeIds.every((id) =>
              byKind("peek").some((e) => e.sessionId === id && e.at >= wakeAt.get(id)!),
            ),
          120_000,
          "wakes",
        );
      const wakeLatency = wakeIds.map(
        (id) =>
          byKind("peek").find((e) => e.sessionId === id && e.at >= wakeAt.get(id)!)!.at -
          wakeAt.get(id)!,
      );
      // Timer lateness of the rest.
      const timerIds = ids.slice(wakeN);
      await waitFor(
        () => byKind("expired").length >= timerIds.length,
        (expiryS + spreadS + 120) * 1000,
        "expiries",
      );
      const lateness = byKind("expired").map((e) => e.at - expiresAt.get(e.sessionId as string)!);
      Object.assign(result, {
        sessions,
        expiryS,
        parkedInSeconds: Math.round(parkedInMs / 100) / 10,
        parkedPerSessionPerMinute: {
          statements: Math.round((parked.calls / sessions / (windowS / 60)) * 1000) / 1000,
          walBytes: Math.round(parked.wal / sessions / (windowS / 60)),
          walBytesAllSources: Math.round(parked.walAll / sessions / (windowS / 60)),
          rowsWritten: Math.round((parked.rowsWritten / sessions / (windowS / 60)) * 1000) / 1000,
        },
        parkedStatementsPerSecond: Math.round((parked.calls / windowS) * 10) / 10,
        parkedTop: parked.top.map((row) => ({
          perSecond: Math.round((row.calls / windowS) * 100) / 100,
          query: row.query,
        })),
        controlMemoryMB: {
          rssBefore: Math.round(memBefore.rss / 1e6),
          rssParked: Math.round(memParked.rss / 1e6),
          heapBefore: Math.round(memBefore.heap / 1e6),
          heapParked: Math.round(memParked.heap / 1e6),
          rssPerParkedSessionKB: Math.round((memParked.rss - memBefore.rss) / sessions / 100) / 10,
          heapPerParkedSessionKB:
            Math.round((memParked.heap - memBefore.heap) / sessions / 100) / 10,
        },
        connections: { before: connBefore, parked: connParked },
        wakeLatencyMs: dist(wakeLatency),
        timerLatenessMs: dist(lateness),
      });
    } else if (scenario === "cancel") {
      const sessions = Number(process.env.BENCH_SESSIONS ?? 10);
      children.push(await spawnChild("turn", "turn", env));
      children.push(await spawnChild("control", "control", env));
      const ids = Array.from({ length: sessions }, () => crypto.randomUUID());
      await addSessions(ids, { pending: 1, turnMs: 30_000 });
      for (const id of ids) await signal(id, "userMessage");
      await waitFor(() => byKind("start").length >= sessions, 60_000, "turn starts");
      await Bun.sleep(1_000);
      const cancelAt = new Map<string, number>();
      for (const id of ids) {
        await admin`update ${admin(WORK)} set interrupt = true where session_id = ${id}`;
        cancelAt.set(id, Date.now());
        await signal(id, "sessionControl");
        await Bun.sleep(50);
      }
      await waitFor(() => byKind("aborted").length >= sessions, 60_000, "aborts");
      const of = (kind: string) =>
        ids.map(
          (id) =>
            byKind(kind).find((e) => e.sessionId === id && e.at >= cancelAt.get(id)!)!.at -
            cancelAt.get(id)!,
        );
      Object.assign(result, {
        sessions,
        cancelToSettleMs: dist(of("settle")),
        cancelToTurnAbortMs: dist(of("aborted")),
      });
    } else if (scenario === "kill" || scenario === "netcut" || scenario === "falserecovery") {
      const sessions = Number(process.env.BENCH_SESSIONS ?? 3);
      const cut = process.env.BENCH_CUT ?? "long";
      const turnMs =
        scenario === "kill"
          ? 20_000
          : scenario === "falserecovery"
            ? 15_000
            : cut === "short"
              ? 15_000
              : cut === "long"
                ? 6_000
                : 60_000;
      const cutMs = cut === "short" ? Math.floor(LEASE_MS / 3) : LEASE_MS * 2 + 5_000;
      let victimEnv = env;
      if (scenario === "netcut") {
        proxy = startProxy({ host: pgUrl.hostname, port: pgPort });
        const viaProxy = (url: string) => {
          const parsed = new URL(url);
          parsed.port = String(proxy!.port);
          return parsed.toString();
        };
        victimEnv = { ...env, BENCH_PG_URL: viaProxy(shared.appUrl) };
      }
      const victim = await spawnChild("turn", "victim", victimEnv);
      children.push(victim);
      children.push(await spawnChild("control", "control", env));
      const ids = Array.from({ length: sessions }, () => crypto.randomUUID());
      await addSessions(ids, { pending: 1, turnMs });
      for (const id of ids) await signal(id, "userMessage");
      await waitFor(() => byKind("start").length >= sessions, 60_000, "turn starts");
      await Bun.sleep(2_000);
      const faultAt = Date.now();
      if (scenario === "kill") {
        victim.process.kill("SIGKILL");
        children.push(await spawnChild("turn", "rescuer", env));
      } else if (scenario === "netcut") {
        proxy!.setCut(true);
        children.push(await spawnChild("turn", "rescuer", env));
        setTimeout(() => proxy!.setCut(false), cutMs);
      } else if (ENGINE === "dbos") {
        await Bun.write(falseRecoverFile, victim.executorId);
        children.find((child) => child.worker === "control")!.process.kill("SIGUSR2");
      } else {
        // The sweeper's lost declaration while the worker is live and connected.
        await admin`update orchestrator_turn_dispatches set worker_lease_expires_at = now() - interval '1 second' where state = 'running'`;
        await sweepOrchestratorTurnDispatches(app.db, {
          retentionMs: 3_600_000,
          purgeLimit: 0,
          markLost: true,
        });
      }
      const doneOk = async () => {
        const [row] = await admin<{ n: number }[]>`
          select count(*)::int as n from ${admin(WORK)} where session_id = any(${ids}::uuid[]) and replies > 0 and pending = 0`;
        return (row?.n ?? 0) >= sessions;
      };
      await waitFor(doneOk, 240_000, "all replies");
      // Let late executions (a healed victim) finish and try to write.
      await Bun.sleep(
        scenario === "netcut" ? Math.max(0, faultAt + cutMs + 15_000 - Date.now()) : 20_000,
      );
      const firstAttempt = new Map(
        ids.map((id) => [id, byKind("start").find((e) => e.sessionId === id)!]),
      );
      const recovered = ids.flatMap((id) => {
        const next = byKind("start").find((e) => e.sessionId === id && e.at > faultAt);
        return next ? [next.at - faultAt] : [];
      });
      const victimStop = ids.flatMap((id) => {
        const first = firstAttempt.get(id)!;
        const end = events.find(
          (e) =>
            (e.kind === "end" || e.kind === "aborted") &&
            e.attemptId === first.attemptId &&
            e.worker === "victim",
        );
        return end
          ? [
              {
                atMs: end.at - faultAt,
                how:
                  end.kind === "aborted" ? "aborted" : end.committed ? "committed" : "write-fenced",
              },
            ]
          : [];
      });
      const lateWrites = events.filter(
        (e) => e.kind === "end" && e.worker === "victim" && e.at > faultAt,
      );
      Object.assign(result, {
        sessions,
        turnMs,
        ...(scenario === "netcut" ? { cut, cutMs } : {}),
        dbos:
          ENGINE === "dbos"
            ? {
                turnRecovery: process.env.BENCH_TURN_RECOVERY ?? "lost",
                selfFence: process.env.BENCH_SELF_FENCE === "1",
              }
            : undefined,
        faultToNewAttemptStartMs: dist(recovered),
        victimFirstAttempt: victimStop,
        victimWritesAfterFault: lateWrites.map((e) => ({
          committed: e.committed,
          atMs: e.at - faultAt,
        })),
        perMessage: await perMessage(ids),
        recoverDispatchCalls: byKind("recoverDispatch").length,
        noopTurns: byKind("noop").length,
        falseRecovered: byKind("falseRecovered").map((e) => e.workflows),
      });
    }
    await app.close();
    for (const child of children)
      if (child.process.exitCode === null) child.process.kill("SIGTERM");
    const reports = await Promise.all(
      children.map((child) => Promise.race([child.report, Bun.sleep(20_000).then(() => null)])),
    );
    result.childStats = reports
      .filter(Boolean)
      .map((report) => ({ worker: report!.worker, stats: report!.stats }));
    console.log(JSON.stringify(result, null, 2));
    if (process.env.BENCH_JSON) await Bun.write(process.env.BENCH_JSON, JSON.stringify(result));
  } finally {
    for (const child of children)
      if (child.process.exitCode === null) child.process.kill("SIGKILL");
    await dbosSignaller?.close().catch(() => undefined);
    proxy?.stop();
    server.stop(true);
    await admin.end();
    await shared.release();
  }
  process.exit(0);
}

if (role === "control" || role === "turn") await runChild(role);
else await runParent();
