import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { ScheduledTask } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  closeSlackInteractionDelivery,
  createDb,
  createScheduledTask,
  createSession,
  reviewScheduledTaskBlockers,
  updateScheduledTask,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { migrate } from "@opengeni/db/migrate";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { decideScheduledTaskBlocker } from "../src/scheduled-task-blockers";

// Migration 2183 as deployed: a dedicated schema, migrated by an owner that row
// security binds, and written to by an API from before runs could be replaced.
// Embedded installs with the "scoped" strategy connect as that owner instead of
// opengeni_app, so every case holds for both.

setDefaultTimeout(180_000);

const MIGRATION = "2183_replaced_runs_in_earlier_apis.sql";
const FAILED = "scheduled_turn_failed";
const REPLACED = "scheduled_replaced_by_newer_run";

let installed: RestrictedRuntimeTestDatabase;
let app: DbClient;
let owner: DbClient;
let workspace: { accountId: string; workspaceId: string; subjectId: string };
let writers: { role: string; db: Database }[];

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("replaced-runs-earlier-api");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  installed = acquired;
  const searchPath = `${installed.schema},opengeni_private`;
  app = createDb(installed.appUrl, { max: 2, searchPath });
  owner = createDb(installed.ownerUrl, { max: 2, searchPath, rlsStrategy: "scoped" });
  writers = [
    { role: "opengeni_app", db: app.db },
    { role: installed.ownerRole, db: owner.db },
  ];
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Replaced runs",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Replaced runs",
    subjectId: crypto.randomUUID(),
  });
  workspace = access.workspaceGrants[0]!;
}, 300_000);

afterAll(async () => {
  await app?.close();
  await owner?.close();
  await installed?.release();
}, 60_000);

/** An hourly schedule in its own chat, which a Slack thread waits on. */
async function scheduleWithThread() {
  const session = await createSession(app.db, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    initialMessage: "Check the queue",
    resources: [],
    tools: [],
    metadata: {},
    model: testSettings().openaiModel,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: workspace.subjectId, label: "Owner" },
    createdByContext: {},
  });
  const created = await createScheduledTask(app.db, {
    ...workspace,
    name: "Check the queue",
    status: "active",
    schedule: { type: "interval", everySeconds: 3_600 },
    temporalScheduleId: `schedule-${crypto.randomUUID()}`,
    runMode: "reusable_session",
    overlapPolicy: "skip",
    agentConfig: { prompt: "Check the queue", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: workspace.subjectId },
  });
  const task = await updateScheduledTask(app.db, workspace.workspaceId, created.id, {
    reusableSessionId: session.id,
  });
  const threadId = crypto.randomUUID();
  const claimHolderId = crypto.randomUUID();
  await installed.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    // The API delivers answers to this thread now.
    await sql`
      insert into slack_interactions (id, account_id, workspace_id, connection_id, slack_team_id,
        slack_channel_id, slack_thread_ts, route_key, triggering_provider_event_id,
        owning_subject_id, visibility, session_reservation_id, session_id,
        delivery_claim_holder_id, delivery_claim_expires_at)
      values (${threadId}, ${workspace.accountId}, ${workspace.workspaceId},
        ${crypto.randomUUID()}, 'T1', 'C1', '1.0', ${`route-${threadId}`}, 'event',
        ${workspace.subjectId}, 'workspace', ${session.id}, ${session.id}, ${claimHolderId},
        now() + interval '1 hour')`;
  });
  return { task, threadId, claimHolderId, sequence: 1_000 };
}
type Scheduled = Awaited<ReturnType<typeof scheduleWithThread>>;

/** Runs that ended without starting, or failed, with their turn's last event. */
async function settleRuns(scheduled: Scheduled, ...errors: string[]) {
  const { accountId, workspaceId } = workspace;
  const { id: taskId, reusableSessionId: sessionId } = scheduled.task;
  await installed.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    for (const error of errors) {
      const runId = crypto.randomUUID();
      const turnId = crypto.randomUUID();
      const failed = error === FAILED;
      scheduled.sequence += 1;
      await sql`
        insert into scheduled_task_runs (id, account_id, workspace_id, task_id, session_id, status,
          trigger_type, action_kind, completed_at, created_at, error)
        values (${runId}, ${accountId}, ${workspaceId}, ${taskId}, ${sessionId},
          ${failed ? "failed" : "skipped"}, 'scheduled', 'agent_turn', now(), clock_timestamp(),
          ${error})`;
      await sql`
        insert into session_turns (id, account_id, workspace_id, session_id, trigger_event_id,
          temporal_workflow_id, status, position, prompt, model, reasoning_effort,
          sandbox_backend, scheduled_task_run_id)
        values (${turnId}, ${accountId}, ${workspaceId}, ${sessionId}, ${crypto.randomUUID()},
          ${`turn-${turnId}`}, ${failed ? "failed" : "cancelled"}, ${scheduled.sequence}, 'Check',
          'model', 'medium', 'none', ${runId})`;
      await sql`
        insert into session_events (account_id, workspace_id, session_id, turn_id, sequence, type,
          turn_association)
        values (${accountId}, ${workspaceId}, ${sessionId}, ${turnId}, ${scheduled.sequence},
          ${failed ? "turn.failed" : "turn.cancelled"}, 'current')`;
    }
  });
}

/** An earlier API counts a replaced run as any other skipped one. */
async function reviewAsEarlierApi(db: Database, task: ScheduledTask) {
  await reviewScheduledTaskBlockers(db, workspace.workspaceId, task.id, (facts) =>
    decideScheduledTaskBlocker({
      ...facts,
      runs: facts.runs.map((run) =>
        run.error === REPLACED ? { ...run, error: "scheduled_session_not_idle" } : run,
      ),
    }),
  );
  const [row] = await installed.admin<{ state: string }[]>`
    select state from scheduled_task_blocker_reviews where task_id = ${task.id}`;
  return row!.state;
}

/** An earlier API takes the ended turns for the end of the thread's task. */
async function closeAsEarlierApi(db: Database, scheduled: Scheduled) {
  const closed = await closeSlackInteractionDelivery(db, {
    id: scheduled.threadId,
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    claimHolderId: scheduled.claimHolderId,
    sequence: scheduled.sequence,
    state: "cancelled",
    settledTurn: true,
  });
  expect(closed).toBe(true);
  const [row] = await installed.admin<{ state: string }[]>`
    select terminal_delivery_state as state from slack_interactions where id = ${scheduled.threadId}`;
  return row!.state;
}

test("the runtime role and the migration owner are both bound by row security", async () => {
  const roles = await installed.admin`
    select rolname, rolsuper, rolbypassrls from pg_roles
    where rolname in ('opengeni_app', ${installed.ownerRole}) order by rolname`;
  expect(roles.map((role) => ({ ...role }))).toEqual(
    writers
      .map(({ role }) => ({ rolname: role, rolsuper: false, rolbypassrls: false }))
      .sort((a, b) => (a.rolname < b.rolname ? -1 : 1)),
  );
});

test("runs replaced before the migration no longer count once it is applied", async () => {
  await installed.admin.unsafe(`
    drop function opengeni_private.blocker_review_leaves_out_replaced_runs_v1() cascade;
    drop function opengeni_private.slack_delivery_stays_open_for_newer_run_v1() cascade;`);
  const removed = await installed.admin`
    delete from schema_migrations where name = ${MIGRATION} returning name`;
  expect(removed).toHaveLength(1);

  // Without it, an earlier API tells the owner and closes the thread.
  for (const { db } of writers) {
    const before = await scheduleWithThread();
    await settleRuns(before, REPLACED, REPLACED, REPLACED);
    expect(await reviewAsEarlierApi(db, before.task)).toBe("notified");
    expect(await closeAsEarlierApi(db, before)).toBe("cancelled");
  }

  const replaced = await Promise.all(writers.map(() => scheduleWithThread()));
  for (const scheduled of replaced) await settleRuns(scheduled, REPLACED, REPLACED, REPLACED);
  await migrate(installed.ownerUrl, installed.schema, {
    applicationDatabaseRoles: ["opengeni_app"],
  });
  for (const [index, { db }] of writers.entries()) {
    expect(await reviewAsEarlierApi(db, replaced[index]!.task)).toBe("clear");
    expect(await closeAsEarlierApi(db, replaced[index]!)).toBe("open");
  }
});

test("real failures and stops among replaced runs still tell the owner and close the thread", async () => {
  for (const { db } of writers) {
    const scheduled = await scheduleWithThread();
    await settleRuns(scheduled, FAILED, REPLACED, FAILED, REPLACED);
    expect(await reviewAsEarlierApi(db, scheduled.task)).toBe("clear");
    await settleRuns(scheduled, FAILED);
    expect(await reviewAsEarlierApi(db, scheduled.task)).toBe("notified");
    expect(await closeAsEarlierApi(db, scheduled)).toBe("cancelled");

    const stopped = await scheduleWithThread();
    await settleRuns(stopped, REPLACED, "scheduled_session_cancelled");
    expect(await closeAsEarlierApi(db, stopped)).toBe("cancelled");
  }
});

test("only a turn that answered with text closes the thread beside a replaced run", async () => {
  for (const { db } of writers) {
    for (const [output, state] of [
      ["\n", "open"],
      ["The queue is empty.\n", "cancelled"],
    ] as const) {
      const scheduled = await scheduleWithThread();
      scheduled.sequence += 1;
      await installed.admin.begin(async (sql) => {
        await sql`set local session_replication_role = replica`;
        await sql`
          insert into session_events (account_id, workspace_id, session_id, turn_id, sequence, type,
            turn_association, payload)
          values (${workspace.accountId}, ${workspace.workspaceId},
            ${scheduled.task.reusableSessionId}, ${crypto.randomUUID()}, ${scheduled.sequence},
            'turn.completed', 'current', jsonb_build_object('output', ${output}::text))`;
      });
      await settleRuns(scheduled, REPLACED);
      expect(await closeAsEarlierApi(db, scheduled)).toBe(state);
    }
  }
});

test("the triggers never compile their queries", async () => {
  const functions = await installed.admin<{ jit: boolean }[]>`
    select 'jit=off' = any(proconfig) as jit from pg_proc
    where proname in ('blocker_review_leaves_out_replaced_runs_v1',
      'slack_delivery_stays_open_for_newer_run_v1')`;
  expect(functions.map(({ jit }) => jit)).toEqual([true, true]);
});

test("a trigger that can't read what it needs leaves the earlier API's write as it is", async () => {
  // Reviewed while readable by the caller, then hidden from the trigger alone.
  const scheduled = await scheduleWithThread();
  await settleRuns(scheduled, REPLACED, REPLACED, REPLACED);
  await installed.admin.unsafe(`
    alter function opengeni_private.blocker_review_leaves_out_replaced_runs_v1()
      set search_path = pg_catalog, pg_temp;
    alter function opengeni_private.slack_delivery_stays_open_for_newer_run_v1()
      set search_path = pg_catalog, pg_temp;`);
  try {
    expect(await reviewAsEarlierApi(app.db, scheduled.task)).toBe("notified");
    expect(await closeAsEarlierApi(app.db, scheduled)).toBe("cancelled");
  } finally {
    await installed.admin.unsafe(`
      alter function opengeni_private.blocker_review_leaves_out_replaced_runs_v1()
        set search_path = pg_catalog, ${installed.schema}, pg_temp;
      alter function opengeni_private.slack_delivery_stays_open_for_newer_run_v1()
        set search_path = pg_catalog, ${installed.schema}, pg_temp;`);
  }

  // Row security hides the runs of another person's private chat.
  const hidden = await scheduleWithThread();
  await settleRuns(hidden, REPLACED, REPLACED, REPLACED);
  const runs = await installed.admin<{ id: string }[]>`
    select id from scheduled_task_runs where task_id = ${hidden.task.id} order by created_at`;
  await installed.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`update sessions set visibility = 'user_private', owner_subject_id = 'someone-else',
      owner_organization_membership_id = ${crypto.randomUUID()}
      where id = ${hidden.task.reusableSessionId}`;
  });
  const state = await installed.admin.begin(async (sql) => {
    await sql`set local role opengeni_app`;
    await sql`select set_config('opengeni.account_id', ${workspace.accountId}, true),
      set_config('opengeni.workspace_id', ${workspace.workspaceId}, true),
      set_config('opengeni.subject_id', ${workspace.subjectId}, true)`;
    const visible = await sql`select id from scheduled_task_runs where task_id = ${hidden.task.id}`;
    expect(visible).toHaveLength(0);
    const [row] = await sql<{ state: string }[]>`
      insert into scheduled_task_blocker_reviews (task_id, account_id, workspace_id,
        reviewed_run_id, state, reason, message, blocked_run_id, blocked_since)
      values (${hidden.task.id}, ${workspace.accountId}, ${workspace.workspaceId},
        ${runs[2]!.id}, 'notified', 'reason', 'message', ${runs[0]!.id}, now())
      returning state`;
    return row!.state;
  });
  expect(state).toBe("notified");
});
