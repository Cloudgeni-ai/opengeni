import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  countScheduledTasksNeedingAttention,
  createDb,
  createScheduledTask,
  getScheduledTaskRunSummaries,
  SCHEDULED_TASK_RUN_SUMMARY_FAILURE_DEPTH,
  SCHEDULED_TASK_RUN_SUMMARY_RUNS,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("scheduled-task-run-summaries");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function workspace() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "run-summary-test",
    accountExternalId: `account-${suffix}`,
    accountName: "Run summary test",
    workspaceExternalSource: "run-summary-test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Run summary test",
    subjectId: `user:${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
  };
}

type Ws = Awaited<ReturnType<typeof workspace>>;

/**
 * Seeds run history directly. These tests cover reading it; admission and
 * settlement have their own tests, so the triggers that guard them are off
 * for the seeding statement only.
 */
async function seed(statement: (sql: SharedTestDatabase["admin"]) => Promise<unknown>) {
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await statement(sql as unknown as SharedTestDatabase["admin"]);
  });
}

async function task(
  ws: Ws,
  options: { status?: "active" | "paused"; owner?: string | null; name?: string } = {},
) {
  const owner = options.owner === undefined ? ws.subjectId : options.owner;
  return await createScheduledTask(client.db, {
    accountId: ws.accountId,
    workspaceId: ws.workspaceId,
    name: options.name ?? "Automation",
    status: options.status ?? "active",
    visibility: "workspace_shared",
    schedule: { type: "manual" },
    temporalScheduleId: `run-summary-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Run", resources: [], tools: [], metadata: {}, sandboxBackend: "none" },
    metadata: {},
    createdBy:
      owner === null
        ? { kind: "service", subjectId: "scheduler" }
        : { kind: "subject", subjectId: owner },
  } as never);
}

/** Runs oldest first; each a minute after the one before. */
async function runs(
  ws: Ws,
  taskId: string,
  statuses: ReadonlyArray<"queued" | "dispatched" | "succeeded" | "failed" | "skipped">,
) {
  const start = Date.now() - statuses.length * 60_000;
  const ids: string[] = [];
  for (const [index, status] of statuses.entries()) {
    const id = crypto.randomUUID();
    ids.push(id);
    const at = new Date(start + index * 60_000).toISOString();
    // An agent run in flight carries its accepted execution; a sync run needs none.
    const inFlight = status === "queued" || status === "dispatched";
    await seed(
      (sql) => sql`
      insert into scheduled_task_runs (id, account_id, workspace_id, task_id, status, trigger_type,
        action_kind, fired_at, created_at, updated_at, completed_at, error)
      values (${id}, ${ws.accountId}, ${ws.workspaceId}, ${taskId}, ${status}, 'scheduled',
        ${inFlight ? "app_sync" : "agent_turn"}, ${at}, ${at}, ${at},
        ${status === "succeeded" || status === "failed" || status === "skipped" ? at : null},
        ${status === "failed" ? `scheduled_turn_failed` : status === "skipped" ? "scheduled_session_paused" : null})`,
    );
  }
  return ids;
}

test("a summary counts recent finished runs and names the newest run and newest failure", async () => {
  const ws = await workspace();
  const busy = await task(ws, { name: "Busy" });
  const idle = await task(ws, { name: "Idle" });
  const ids = await runs(ws, busy.id, ["succeeded", "failed", "skipped", "succeeded", "queued"]);
  const summaries = await getScheduledTaskRunSummaries(client.db, ws.workspaceId, [
    busy.id,
    idle.id,
  ]);
  expect(summaries.get(busy.id)).toEqual({
    recent: { total: 4, succeeded: 2, failed: 1, skipped: 1 },
    lastRun: expect.objectContaining({ id: ids[4], status: "queued", completedAt: null }),
    lastFailure: expect.objectContaining({
      id: ids[1],
      status: "failed",
      triggerType: "scheduled",
      error: "scheduled_turn_failed",
    }),
  });
  expect(summaries.get(idle.id)).toEqual({
    recent: { total: 0, succeeded: 0, failed: 0, skipped: 0 },
    lastRun: null,
    lastFailure: null,
  });
  expect(await getScheduledTaskRunSummaries(client.db, ws.workspaceId, [])).toEqual(new Map());
});

test("the counts cover only the newest finished runs, and an old failure is not dug up", async () => {
  const ws = await workspace();
  const automation = await task(ws);
  await runs(ws, automation.id, [
    "failed",
    ...Array.from({ length: SCHEDULED_TASK_RUN_SUMMARY_FAILURE_DEPTH }, () => "succeeded" as const),
  ]);
  const summary = (
    await getScheduledTaskRunSummaries(client.db, ws.workspaceId, [automation.id])
  ).get(automation.id)!;
  expect(summary.recent).toEqual({
    total: SCHEDULED_TASK_RUN_SUMMARY_RUNS,
    succeeded: SCHEDULED_TASK_RUN_SUMMARY_RUNS,
    failed: 0,
    skipped: 0,
  });
  expect(summary.lastFailure).toBeNull();
});

test("another workspace's runs are never read", async () => {
  const mine = await workspace();
  const theirs = await workspace();
  const theirTask = await task(theirs);
  await runs(theirs, theirTask.id, ["failed"]);
  const summary = (
    await getScheduledTaskRunSummaries(client.db, mine.workspaceId, [theirTask.id])
  ).get(theirTask.id);
  expect(summary?.lastRun ?? null).toBeNull();
  expect(summary?.recent.total ?? 0).toBe(0);
});

test("automations needing their owner: self-paused, flagged, or newest run failed", async () => {
  const ws = await workspace();
  const failing = await task(ws, { name: "Failing" });
  await runs(ws, failing.id, ["succeeded", "failed"]);
  const recovered = await task(ws, { name: "Recovered" });
  await runs(ws, recovered.id, ["failed", "succeeded"]);
  const selfPaused = await task(ws, { name: "Self-paused", status: "paused" });
  const [blockedRun] = await runs(ws, selfPaused.id, ["skipped"]);
  await seed(
    (sql) => sql`
    insert into scheduled_task_blocker_reviews (task_id, account_id, workspace_id, state, reason,
      message, blocked_run_id, blocked_since)
    values (${selfPaused.id}, ${ws.accountId}, ${ws.workspaceId}, 'paused',
      'scheduled_session_paused', 'Resume the chat', ${blockedRun!}, now())`,
  );
  // Paused by a person after failing: nothing to fix until it is resumed.
  const pausedByPerson = await task(ws, { name: "Paused", status: "paused" });
  await runs(ws, pausedByPerson.id, ["failed"]);
  const deleted = await task(ws, { name: "Deleted" });
  await runs(ws, deleted.id, ["failed"]);
  await shared.admin`update scheduled_tasks set status = 'paused' where id = ${deleted.id}`;
  await shared.admin`update scheduled_tasks set deleted_at = now() where id = ${deleted.id}`;
  const someoneElses = await task(ws, { name: "Someone else's", owner: "user:someone-else" });
  await runs(ws, someoneElses.id, ["failed"]);
  const ownerless = await task(ws, { name: "Service", owner: null });
  await runs(ws, ownerless.id, ["failed"]);

  expect(
    await countScheduledTasksNeedingAttention(client.db, ws.workspaceId, {
      ownerSubjectId: ws.subjectId,
      includeOwnerless: false,
    }),
  ).toBe(2);
  expect(
    await countScheduledTasksNeedingAttention(client.db, ws.workspaceId, {
      ownerSubjectId: ws.subjectId,
      includeOwnerless: true,
    }),
  ).toBe(3);
  expect(
    await countScheduledTasksNeedingAttention(client.db, ws.workspaceId, {
      ownerSubjectId: null,
      includeOwnerless: false,
    }),
  ).toBe(0);
});

test("a page of 100 automations with 1,000 runs each is one indexed read", async () => {
  const ws = await workspace();
  const tasks = [];
  for (let index = 0; index < 100; index += 1) tasks.push(await task(ws, { name: `A${index}` }));
  const ids = tasks.map((each) => each.id);
  // 100,000 runs: mostly successes, a failure every 7th, a skip every 11th.
  await seed(
    (sql) => sql`
    insert into scheduled_task_runs (account_id, workspace_id, task_id, status, trigger_type,
      fired_at, created_at, updated_at, completed_at, error)
    select ${ws.accountId}::uuid, ${ws.workspaceId}::uuid, task_id,
      case when n % 7 = 0 then 'failed' when n % 11 = 0 then 'skipped' else 'succeeded' end,
      'scheduled', at, at, at, at,
      case when n % 7 = 0 then 'scheduled_turn_failed' end
    from unnest(${ids}::uuid[]) as task_id,
      generate_series(1, 1000) as n,
      lateral (select now() - make_interval(mins => 1000 - n)) as t(at)`,
  );
  await shared.admin`analyze scheduled_task_runs`;

  const started = performance.now();
  const summaries = await getScheduledTaskRunSummaries(client.db, ws.workspaceId, ids);
  const summaryMs = performance.now() - started;
  expect(summaries.size).toBe(100);
  const sample = summaries.get(ids[0]!)!;
  expect(sample.recent.total).toBe(SCHEDULED_TASK_RUN_SUMMARY_RUNS);
  expect(sample.lastRun?.status).toBe("succeeded");
  expect(sample.lastFailure?.error).toBe("scheduled_turn_failed");

  const countStarted = performance.now();
  expect(
    await countScheduledTasksNeedingAttention(client.db, ws.workspaceId, {
      ownerSubjectId: ws.subjectId,
      includeOwnerless: false,
    }),
  ).toBe(0);
  const countMs = performance.now() - countStarted;
  // Generous bounds for shared CI machines; a sequential scan of 100,000 runs
  // per task (the N+1 or unindexed shape) is far slower.
  expect(summaryMs).toBeLessThan(2_000);
  expect(countMs).toBeLessThan(2_000);
  console.info(
    `run summaries: 100 automations x 1000 runs in ${summaryMs.toFixed(1)} ms; attention count in ${countMs.toFixed(1)} ms`,
  );

  // Each per-task read walks the (workspace_id, task_id, created_at) index.
  const [plan] = await shared.admin.unsafe(
    `explain (format json)
     select candidate.id from scheduled_task_runs candidate
     where candidate.workspace_id = $1 and candidate.task_id = $2
     order by candidate.created_at desc, candidate.id desc limit 1`,
    [ws.workspaceId, ids[0]!],
  );
  expect(JSON.stringify(plan)).toContain("scheduled_task_runs_workspace_task_created_idx");
}, 60_000);
