import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { ScheduledTask, ScheduledTaskScheduleSpec } from "@opengeni/contracts";
import { appliedScheduleOf } from "@opengeni/orchestrator/testing";
import { applyScheduledTaskSchedule } from "@opengeni/orchestrator/testing";
import { bootstrapWorkspace, createDb, createScheduledTask, type DbClient } from "@opengeni/db";
import { orchestratorDbosSchema } from "@opengeni/orchestrator/testing";
import {
  databaseClockMs,
  saveScheduledTaskOrchestration,
  withScheduledTaskScope,
} from "@opengeni/orchestrator/testing";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import {
  openPostgresWorkerJobs,
  type PostgresWorkerJobs,
} from "../src/orchestrator/jobs/worker-jobs";

// Fire delay of Postgres-owned user schedules: the time from a fire's nominal
// time to the start of its dispatch step, with the production tick and job
// lane settings on PostgreSQL (docs/postgres-orchestrator.md §2.4). The
// reservation (per-organization start pacing) is stubbed to start at once, so
// this measures the orchestrator alone; the dispatch step only records when it
// started.
//
// Sizes are small by default. For a full measurement set
// OPENGENI_FIRE_LATENCY_IDLE_SAMPLES (default 6) and
// OPENGENI_FIRE_LATENCY_LOADED_TASKS (default 100); the results are printed.

const SCHEMA = "og_fire_latency";
const IDLE_SAMPLES = Number(process.env.OPENGENI_FIRE_LATENCY_IDLE_SAMPLES ?? 6);
const LOADED_TASKS = Number(process.env.OPENGENI_FIRE_LATENCY_LOADED_TASKS ?? 100);
const IDLE_WINDOW_MS = Number(process.env.OPENGENI_FIRE_LATENCY_IDLE_WINDOW_MS ?? 10_000);

let shared: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let worker: PostgresWorkerJobs | null = null;
let scope: { accountId: string; workspaceId: string; subjectId: string } | null = null;
/** Database clock minus process clock. */
let clockOffsetMs = 0;
const pickedUp = new Map<string, number>();
const dispatched = new Map<string, number>();
const report: string[] = [];
const quiet = { info: () => undefined, warn: () => undefined, error: () => undefined };

beforeAll(async () => {
  shared = await acquireRestrictedRuntimeTestDatabase("scheduled-task-fire-latency", SCHEMA);
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  // The production pool size.
  client = createDb(shared.appUrl, { max: 10, searchPath: SCHEMA });
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Fire latency",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Fire latency",
    subjectId: crypto.randomUUID(),
  });
  scope = access.workspaceGrants[0]!;
  const before = Date.now();
  const dbMs = await databaseClockMs(client.db);
  clockOffsetMs = dbMs - (before + Date.now()) / 2;
  worker = await controlWorker(client);
}, 300_000);

afterAll(async () => {
  await worker?.close();
  await client?.close();
  await shared?.release();
  if (report.length > 0) console.info(`\nScheduled task fire delay\n${report.join("\n")}`);
}, 120_000);

const activities = {
  reserveScheduledTaskStartSlot: async (input: { taskId: string }) => {
    if (!pickedUp.has(input.taskId)) pickedUp.set(input.taskId, Date.now());
    return { delayMs: 0 };
  },
  dispatchScheduledTaskRun: async (input: { taskId: string }) => {
    if (!dispatched.has(input.taskId)) dispatched.set(input.taskId, Date.now());
  },
  recordScheduledTaskDispatchFailure: async () => undefined,
};

/**
 * A control worker through the worker's own entry, on its own pool:
 * production lanes, idle polling, tick interval and end-of-fire handling.
 */
async function controlWorker(on: DbClient): Promise<PostgresWorkerJobs> {
  const opened = (await openPostgresWorkerJobs({
    settings: testSettings({ databaseUrl: shared!.appUrl, dbSchema: SCHEMA }),
    engines: {
      primary: "postgres",
      temporal: false,
      postgres: true,
      postgresDrainNeedsMarker: false,
    },
    db: on.db,
    role: "control",
    observability: quiet as never,
  }))!;
  await opened.run(activities);
  return opened;
}

function skipWithoutDb(): boolean {
  return !shared;
}

async function createTask(schedule: ScheduledTaskScheduleSpec): Promise<ScheduledTask> {
  return await createScheduledTask(client!.db, {
    ...scope!,
    name: "Fire latency",
    status: "active",
    schedule,
    temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "skip",
    agentConfig: { prompt: "Measure", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: scope!.subjectId },
  });
}

/** Hand the task to Postgres as the synchronizer does: apply its schedule now. */
async function ownByPostgres(task: ScheduledTask): Promise<void> {
  await withScheduledTaskScope(client!.db, task, async (tx) => {
    const applied = await applyScheduledTaskSchedule({
      tx,
      jobs: worker!.runtime.jobs,
      identity: {
        taskId: task.id,
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        temporalScheduleId: task.temporalScheduleId,
      },
      row: null,
      applied: appliedScheduleOf(task),
      nowMs: await databaseClockMs(tx),
    });
    await saveScheduledTaskOrchestration(tx, applied.row);
  });
}

type Kind = "once" | "every-minute";

function scheduleAt(kind: Kind, nominalMs: number): ScheduledTaskScheduleSpec {
  return kind === "once"
    ? { type: "once", runAt: new Date(nominalMs).toISOString(), timeZone: "UTC" }
    : // Every minute, phased so that the first fire is at the nominal time.
      {
        type: "interval",
        everySeconds: 60,
        startAt: new Date(nominalMs - 5 * 60_000).toISOString(),
      };
}

async function nextWholeSecondAfter(leadMs: number): Promise<number> {
  const nowMs = await databaseClockMs(client!.db);
  return Math.ceil((nowMs + leadMs) / 1_000) * 1_000;
}

async function waitForDispatch(taskIds: string[], deadlineMs: number): Promise<void> {
  while (taskIds.some((id) => !dispatched.has(id))) {
    if (Date.now() + clockOffsetMs > deadlineMs) {
      throw new Error(
        `${taskIds.filter((id) => !dispatched.has(id)).length} of ${taskIds.length} fires never dispatched`,
      );
    }
    await Bun.sleep(20);
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

type Summary = { n: number; p50: number; p95: number; p99: number; max: number };

function summarize(label: string, delays: number[]): Summary {
  const sorted = [...delays].sort((a, b) => a - b);
  const summary = {
    n: sorted.length,
    p50: Math.round(percentile(sorted, 50)),
    p95: Math.round(percentile(sorted, 95)),
    p99: Math.round(percentile(sorted, 99)),
    max: Math.round(sorted.at(-1) ?? Number.NaN),
  };
  report.push(
    `${label}: n=${summary.n} p50=${summary.p50} ms p95=${summary.p95} ms p99=${summary.p99} ms max=${summary.max} ms`,
  );
  return summary;
}

function delaysOf(fires: Array<{ taskId: string; nominalMs: number }>, from: Map<string, number>) {
  return fires.map(({ taskId, nominalMs }) => from.get(taskId)! + clockOffsetMs - nominalMs);
}

/**
 * A time of each task's fire run from DBOS's tables (database clock, returned
 * on the process clock): its creation (when the tick committed it), its
 * dequeue (when a lane, in any process, took it) or the start of its
 * `dispatch` step.
 */
async function jobStepTimes(
  taskIds: string[],
  at: "enqueued" | "dequeued" | "dispatch",
): Promise<Map<string, number>> {
  const dbos = orchestratorDbosSchema(SCHEMA);
  const column =
    at === "enqueued"
      ? "s.created_at"
      : at === "dequeued"
        ? "s.started_at_epoch_ms"
        : "o.started_at_epoch_ms";
  const found = await shared!.admin.unsafe<Array<{ task_id: string; at_ms: number | null }>>(
    `select (i.inputs::jsonb)->0->'input'->>'taskId' as task_id, min(${column})::float8 as at_ms
     from ${dbos}.workflow_status s
     join ${dbos}.workflow_input i on i.workflow_uuid = s.workflow_uuid
     ${at === "dispatch" ? `join ${dbos}.operation_outputs o on o.workflow_uuid = s.workflow_uuid and o.function_name = 'dispatch'` : ""}
     where s.attributes->>'workflowType' = 'scheduledTaskFireWorkflow'
       and (i.inputs::jsonb)->0->'input'->>'taskId' = any($1::text[])
     group by 1`,
    [taskIds],
  );
  return new Map(
    found
      .filter((row) => row.at_ms !== null)
      .map((row) => [row.task_id, Number(row.at_ms) - clockOffsetMs]),
  );
}

async function idleScenario(kind: Kind): Promise<Summary> {
  const fires: Array<{ taskId: string; nominalMs: number }> = [];
  for (let index = 0; index < IDLE_SAMPLES; index += 1) {
    // A random lead puts the nominal time at a random point of the tick's
    // and the job lanes' polling cycles.
    const nominalMs = await nextWholeSecondAfter(1_500 + Math.random() * 1_500);
    const task = await createTask(scheduleAt(kind, nominalMs));
    await ownByPostgres(task);
    fires.push({ taskId: task.id, nominalMs });
    await waitForDispatch([task.id], nominalMs + 20_000);
  }
  summarize(`idle ${kind} pickup`, delaysOf(fires, pickedUp));
  return summarize(`idle ${kind} dispatch`, delaysOf(fires, dispatched));
}

/**
 * Many tasks due at the same nominal time. With other control worker
 * processes, the steps' start times come from the job table, since any
 * process may run them.
 */
async function loadedScenario(kind: Kind, otherWorkers = 0): Promise<Summary> {
  const label = `${LOADED_TASKS} due ${kind}${otherWorkers > 0 ? ` on ${otherWorkers + 1} control worker processes` : ""}`;
  // All tasks are due at the same nominal time.
  const leadMs = 5_000 + LOADED_TASKS * 40;
  const nominalMs = await nextWholeSecondAfter(leadMs);
  const tasks: ScheduledTask[] = [];
  const pending = Array.from({ length: LOADED_TASKS }, (_, index) => index);
  await Promise.all(
    Array.from({ length: 6 }, async () => {
      while (pending.pop() !== undefined) {
        const task = await createTask(scheduleAt(kind, nominalMs));
        await ownByPostgres(task);
        tasks.push(task);
      }
    }),
  );
  const readyMs = await databaseClockMs(client!.db);
  expect(readyMs).toBeLessThan(nominalMs - 1_000);
  await Bun.sleep(Math.max(0, nominalMs - readyMs - 200));
  const cpuBefore = process.cpuUsage();
  const wallBefore = Date.now();
  const ids = tasks.map((task) => task.id);
  if (otherWorkers === 0) {
    await waitForDispatch(ids, nominalMs + 60_000);
  } else {
    while ((await jobStepTimes(ids, "dispatch")).size < ids.length) {
      if (Date.now() + clockOffsetMs > nominalMs + 60_000)
        throw new Error("Fires never dispatched");
      await Bun.sleep(50);
    }
  }
  const cpu = process.cpuUsage(cpuBefore);
  report.push(
    `${label}: this process's CPU ${Math.round((cpu.user + cpu.system) / 1_000)} ms over ${Date.now() - wallBefore} ms`,
  );
  const fires = tasks.map((task) => ({ taskId: task.id, nominalMs }));
  summarize(`${label} enqueued`, delaysOf(fires, await jobStepTimes(ids, "enqueued")));
  if (otherWorkers === 0) {
    summarize(`${label} pickup`, delaysOf(fires, pickedUp));
    return summarize(`${label} dispatch`, delaysOf(fires, dispatched));
  }
  summarize(`${label} pickup`, delaysOf(fires, await jobStepTimes(ids, "dequeued")));
  return summarize(`${label} dispatch`, delaysOf(fires, await jobStepTimes(ids, "dispatch")));
}

describe("scheduled task fire delay on PostgreSQL", () => {
  test("idle control worker: statements per second", async () => {
    if (skipWithoutDb()) return;
    const available = await shared!.admin
      .unsafe("create extension if not exists pg_stat_statements")
      .then(() => shared!.admin`select 1 from pg_stat_statements limit 1`)
      .then(
        () => true,
        () => false,
      );
    if (!available) {
      report.push("idle statements: pg_stat_statements is not loaded; not measured");
      return;
    }
    const dbos = orchestratorDbosSchema(SCHEMA);
    const sample = async () => {
      const [row] = await shared!.admin<
        Array<{ tick: string | null; dbos: string | null; total: string | null }>
      >`
        select
          sum(calls) filter (where query ilike '%scheduled_task_orchestration_claims%') as tick,
          sum(calls) filter (where query ilike ${`%${dbos}%`}) as dbos,
          sum(calls) as total
        from pg_stat_statements s
        join pg_roles r on r.oid = s.userid
        where s.dbid = (select oid from pg_database where datname = current_database())
          and r.rolname = 'opengeni_app'
      `;
      return {
        tick: Number(row?.tick ?? 0),
        dbos: Number(row?.dbos ?? 0),
        total: Number(row?.total ?? 0),
      };
    };
    await Bun.sleep(3_000);
    const start = await sample();
    const startedMs = Date.now();
    await Bun.sleep(IDLE_WINDOW_MS);
    const end = await sample();
    const seconds = (Date.now() - startedMs) / 1_000;
    const rate = (key: "tick" | "dbos" | "total") => ((end[key] - start[key]) / seconds).toFixed(2);
    report.push(
      `idle statements/s over ${seconds.toFixed(1)} s: tick ${rate("tick")}, DBOS ${rate("dbos")}, all app-role ${rate("total")}`,
    );
  }, 120_000);

  test("one-shot fires on an idle worker", async () => {
    if (skipWithoutDb()) return;
    const summary = await idleScenario("once");
    // The tick (every second) enqueues the fire run; DBOS dequeues by polling
    // only (every second, no wake-up), so a fire waits up to one tick plus one
    // poll (docs/postgres-orchestrator.md §2.3).
    expect(summary.p50).toBeLessThan(1_500);
    expect(summary.max).toBeLessThan(2_500);
  }, 300_000);

  test("every-minute fires on an idle worker", async () => {
    if (skipWithoutDb()) return;
    const summary = await idleScenario("every-minute");
    expect(summary.p50).toBeLessThan(1_500);
    expect(summary.max).toBeLessThan(2_500);
  }, 300_000);

  test("one-shot fires with many tasks due at once", async () => {
    if (skipWithoutDb()) return;
    const summary = await loadedScenario("once");
    expect(summary.p50).toBeLessThan(1_500);
  }, 600_000);

  test("every-minute fires with many tasks due at once", async () => {
    if (skipWithoutDb()) return;
    const summary = await loadedScenario("every-minute");
    expect(summary.p50).toBeLessThan(1_500);
  }, 600_000);

  test("one-shot fires with many tasks due at once on two control worker processes (the chart's default)", async () => {
    if (skipWithoutDb()) return;
    // The other control worker runs in its own process, as in a deployment.
    const other = Bun.spawn(
      [
        "bun",
        new URL("./orchestrator-scheduled-task-fire-latency-process-fixture.ts", import.meta.url)
          .pathname,
      ],
      {
        cwd: new URL("..", import.meta.url).pathname,
        env: {
          ...process.env,
          OPENGENI_FIRE_LATENCY_APP_URL: shared!.appUrl,
          OPENGENI_FIRE_LATENCY_SCHEMA: SCHEMA,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
      },
    );
    try {
      const reader = other.stdout.getReader();
      let output = "";
      while (!output.includes("ready")) {
        const { value, done } = await reader.read();
        if (done) throw new Error(`The other control worker exited: ${output}`);
        output += new TextDecoder().decode(value);
      }
      reader.releaseLock();
      const summary = await loadedScenario("once", 1);
      expect(summary.p50).toBeLessThan(1_500);
    } finally {
      other.stdin.end();
      await Promise.race([other.exited, Bun.sleep(30_000)]);
      other.kill();
    }
  }, 600_000);
});
