import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  CreateScheduledTaskRequest,
  type AccessGrant,
  type ScheduledTaskOverlapPolicy,
} from "@opengeni/contracts";
import { createValidatedScheduledTask, replaceWaitingScheduledRuns } from "@opengeni/core";
import {
  appendSessionEvents,
  armSubscriptionCoreCodexCapacityWait,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  listScheduledTaskRuns,
  mutateSessionControlInTransaction,
  requestSessionTurnRecovery,
  withWorkspaceSubjectSessionActivityRls,
} from "@opengeni/db";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

// A schedule keeps at most one run waiting for model or sandbox capacity: its
// next occurrence replaces the older waiting run, which is recorded as
// skipped. Real scheduled dispatch, claims, capacity parks and commands
// against real PostgreSQL in the production RLS posture; no model, no network.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
const bus = new MemoryEventBus();
const REPLACED = "scheduled_replaced_by_newer_run";
const warnings: unknown[] = [];

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("scheduled-waiting-run");
  if (!acquired) throw new Error("Native PostgreSQL required for scheduled waiting run tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
}, 600_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

function settings() {
  return testSettings({
    databaseUrl: shared.appUrl,
    openaiModel: "scripted-model",
    sandboxBackend: "none",
  });
}

async function fixture() {
  const subjectId = `user:scheduled-waiting-run:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "scheduled-waiting-run",
    accountExternalId: crypto.randomUUID(),
    accountName: "Scheduled waiting run",
    workspaceExternalSource: "scheduled-waiting-run",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Scheduled waiting run",
    subjectId,
  });
  const grant: AccessGrant = access.workspaceGrants[0]!;
  // A scheduled run acts as its owner, who needs current organization membership.
  const [personal] = await shared.admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal') returning id`;
  await shared.admin`insert into organization_memberships
    (account_id, subject_id, status, personal_workspace_id)
    values (${grant.accountId}, ${subjectId}, 'active', ${personal!.id})`;
  return { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId, grant };
}
type Ctx = Awaited<ReturnType<typeof fixture>>;

async function chat(ctx: Ctx, initialMessage = "Work through the long task") {
  const session = await createSession(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    createdBy: { kind: "subject", subjectId: ctx.subjectId },
    initialMessage,
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
  });
  return session.id;
}

/** A chat whose opening turn is over, as a schedule's own chat usually is. */
async function idleChat(ctx: Ctx) {
  const sessionId = await chat(ctx);
  await shared.admin`update session_turns set status = 'completed', finished_at = now()
    where session_id = ${sessionId}`;
  await shared.admin`update sessions set status = 'idle', active_turn_id = null
    where id = ${sessionId}`;
  return sessionId;
}

async function schedule(
  ctx: Ctx,
  options: {
    overlapPolicy?: ScheduledTaskOverlapPolicy;
    targetSessionId?: string;
    goal?: string;
  } = {},
) {
  return await createValidatedScheduledTask({
    settings: settings(),
    db: app.db,
    objectStorage: null,
    grant: ctx.grant,
    payload: CreateScheduledTaskRequest.parse({
      name: "Check the queue",
      schedule: { type: "manual" },
      ...(options.targetSessionId
        ? { prompt: "Check the queue", targetSessionId: options.targetSessionId }
        : {
            runMode: "new_session_per_run",
            agentConfig: {
              prompt: "Check the queue",
              ...(options.goal ? { goal: { text: options.goal } } : {}),
            },
          }),
      ...(options.overlapPolicy ? { overlapPolicy: options.overlapPolicy } : {}),
    }),
  });
}

async function fire(ctx: Ctx, taskId: string, triggerType: "scheduled" | "manual" = "scheduled") {
  return await createScheduledTaskActivities(
    async () =>
      ({
        settings: settings(),
        db: app.db,
        bus,
        wakeSessionWorkflow: async () => undefined,
        observability: {
          warn: (_message: string, detail: unknown) => warnings.push(detail),
          info: () => undefined,
          error: () => undefined,
          incrementCounter: () => undefined,
          recordHistogram: () => undefined,
        },
      }) as unknown as ActivityServices,
  ).dispatchScheduledTaskRun({
    workspaceId: ctx.workspaceId,
    taskId,
    producerKey: `scheduled-waiting-run:${crypto.randomUUID()}`,
    ...(triggerType === "scheduled"
      ? { triggerType }
      : {
          triggerType,
          agentRunUsageIdempotencyKey: `scheduled-waiting-run:${crypto.randomUUID()}`,
          initiator: { kind: "subject", subjectId: ctx.subjectId },
        }),
  });
}

async function claim(ctx: Ctx, sessionId: string) {
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(app.db, ctx.workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  return { attemptId, claimed };
}

async function mustClaim(ctx: Ctx, sessionId: string) {
  const { attemptId, claimed } = await claim(ctx, sessionId);
  if (claimed.action !== "claimed") throw new Error(`not claimed: ${JSON.stringify(claimed)}`);
  return { attemptId, turn: claimed.turn };
}

type Resource = "model" | "sandbox";

/** Claim the chat's next turn and park it on capacity, as the turn worker does. */
async function park(ctx: Ctx, sessionId: string, resource: Resource = "model") {
  const { attemptId, turn } = await mustClaim(ctx, sessionId);
  await parkAttempt(ctx, sessionId, turn, attemptId, resource);
  return turn.id;
}

async function parkAttempt(
  ctx: Ctx,
  sessionId: string,
  turn: { id: string; triggerEventId: string | null },
  attemptId: string,
  resource: Resource,
) {
  if (resource === "model") {
    const armed = await armSubscriptionCoreCodexCapacityWait(app.db, {
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId,
      turnId: turn.id,
      attemptId,
      waitReason: "no_eligible_capacity",
      earliestResetAt: new Date(Date.now() + 3_600_000),
      failurePayload: { code: "subscription_capacity_unavailable" },
    });
    expect(armed.action).toBe("waiting");
    return;
  }
  const parked = await requestSessionTurnRecovery(app.db, ctx.workspaceId, {
    sessionId,
    turnId: turn.id,
    triggerEventId: turn.triggerEventId!,
    attemptId,
    reason: "sandbox_capacity",
    retryAfterMs: 30_000,
    sandboxCapacityWait: { backend: "compute", ticket: 7 },
  });
  expect(parked.action).toBe("recovering");
}

/** The schedule's runs, oldest first. */
async function runs(ctx: Ctx, taskId: string) {
  return (await listScheduledTaskRuns(app.db, ctx.workspaceId, taskId))
    .reverse()
    .map((run) => ({ id: run.id, sessionId: run.sessionId, status: run.status, error: run.error }));
}

async function outcomes(ctx: Ctx, taskId: string) {
  return (await runs(ctx, taskId)).map((run) =>
    run.error ? `${run.status}:${run.error}` : run.status,
  );
}

async function chatState(sessionId: string) {
  const [row] = await shared.admin<
    Array<{ status: string; active: string | null; waiters: number; open: number }>
  >`select session.status, turn.status as active,
      (select count(*)::int from subscription_capacity_waiters waiter
        where waiter.session_id = session.id) as waiters,
      (select count(*)::int from session_turns open where open.session_id = session.id
        and open.status in ('queued', 'running', 'recovering', 'waiting_capacity')) as open
    from sessions session left join session_turns turn on turn.id = session.active_turn_id
    where session.id = ${sessionId}`;
  return row!;
}

async function replace(ctx: Ctx, taskId: string, newerRunId: string) {
  const failures: unknown[] = [];
  const replaced = await replaceWaitingScheduledRuns(
    {
      db: app.db,
      bus,
      workflowClient: {
        requestSessionWorkflowWakeDispatch: async () => undefined,
        wakeSessionWorkflow: async () => undefined,
      },
      schedulePromptPostCommit: (task) => void task().catch(() => undefined),
    } as Parameters<typeof replaceWaitingScheduledRuns>[0],
    { workspaceId: ctx.workspaceId, taskId, newerRunId },
    (_runId, error) => failures.push(error),
  );
  return { replaced, failures };
}

/** Chats whose inbox notice says the reply is waiting for capacity. */
async function openWaitNotices(ctx: Ctx) {
  const rows = await shared.admin<Array<{ session_id: string }>>`
    select session_id from opengeni_private.inbox_items
    where workspace_id = ${ctx.workspaceId} and kind = 'notification' and status = 'open'`;
  return rows.map((row) => row.session_id);
}

describe("a schedule that starts a new chat per run", () => {
  for (const resource of ["model", "sandbox"] as const) {
    test(`keeps one run waiting for ${resource} capacity: the newest`, async () => {
      const ctx = await fixture();
      const task = await schedule(ctx);
      for (let occurrence = 0; occurrence < 4; occurrence += 1) {
        await fire(ctx, task.id);
        // A replaced run no longer tells its owner that it will be answered.
        expect(await openWaitNotices(ctx)).toEqual([]);
        const newest = (await runs(ctx, task.id)).at(-1)!.sessionId!;
        await park(ctx, newest, resource);
        expect(await openWaitNotices(ctx)).toEqual(resource === "model" ? [newest] : []);
      }
      expect(await outcomes(ctx, task.id)).toEqual([
        `skipped:${REPLACED}`,
        `skipped:${REPLACED}`,
        `skipped:${REPLACED}`,
        "dispatched",
      ]);
      const all = await runs(ctx, task.id);
      for (const replaced of all.slice(0, -1)) {
        // Nothing is left that returning capacity could start.
        expect(await chatState(replaced.sessionId!)).toEqual({
          status: "idle",
          active: null,
          waiters: 0,
          open: 0,
        });
        expect((await claim(ctx, replaced.sessionId!)).claimed.action).toBe("unclaimed");
      }
      expect(await chatState(all.at(-1)!.sessionId!)).toMatchObject({
        active: resource === "model" ? "waiting_capacity" : "recovering",
        open: 1,
      });
      expect(warnings.splice(0)).toEqual([]);
    });
  }

  test("with overlap skip, the new occurrence replaces the waiting run instead of being skipped", async () => {
    const ctx = await fixture();
    const task = await schedule(ctx, { overlapPolicy: "skip" });
    await fire(ctx, task.id);
    await park(ctx, (await runs(ctx, task.id))[0]!.sessionId!);
    await fire(ctx, task.id);
    expect(await outcomes(ctx, task.id)).toEqual([`skipped:${REPLACED}`, "dispatched"]);
    // A previous run that started is still never doubled up.
    await mustClaim(ctx, (await runs(ctx, task.id))[1]!.sessionId!);
    await fire(ctx, task.id);
    expect(await outcomes(ctx, task.id)).toEqual([
      `skipped:${REPLACED}`,
      "dispatched",
      "skipped:scheduled_session_not_idle",
    ]);
  });

  test("a run with the schedule's own goal is replaced and its goal stops", async () => {
    const ctx = await fixture();
    const task = await schedule(ctx, { goal: "Empty the queue" });
    await fire(ctx, task.id);
    const first = (await runs(ctx, task.id))[0]!;
    await park(ctx, first.sessionId!);
    await fire(ctx, task.id);
    expect(await outcomes(ctx, task.id)).toEqual([`skipped:${REPLACED}`, "dispatched"]);
    const goals = await shared.admin<Array<{ status: string }>>`
      select status from session_goals where session_id = ${first.sessionId}`;
    expect(goals.map((goal) => goal.status)).toEqual(["paused"]);
  });

  test("a started run is never cancelled, whether it runs, answered already or was claimed again", async () => {
    const ctx = await fixture();
    const task = await schedule(ctx);
    // Running now.
    await fire(ctx, task.id);
    const running = (await runs(ctx, task.id))[0]!;
    await mustClaim(ctx, running.sessionId!);
    // Answered in part before the model account ran out.
    await fire(ctx, task.id);
    const answered = (await runs(ctx, task.id))[1]!;
    const { attemptId, turn } = await mustClaim(ctx, answered.sessionId!);
    await appendSessionEvents(app.db, ctx.workspaceId, answered.sessionId!, [
      { type: "agent.message.completed", turnId: turn.id, payload: { text: "Two of five done." } },
    ]);
    await parkAttempt(ctx, answered.sessionId!, turn, attemptId, "model");
    // Sandbox capacity came back and the run was claimed again.
    await fire(ctx, task.id);
    const resumed = (await runs(ctx, task.id))[2]!;
    await park(ctx, resumed.sessionId!, "sandbox");
    await mustClaim(ctx, resumed.sessionId!);

    await fire(ctx, task.id);
    expect(await outcomes(ctx, task.id)).toEqual([
      "dispatched",
      "dispatched",
      "dispatched",
      "dispatched",
    ]);
    expect((await chatState(running.sessionId!)).active).toBe("running");
    expect(await chatState(answered.sessionId!)).toMatchObject({
      active: "waiting_capacity",
      waiters: 1,
    });
    expect((await chatState(resumed.sessionId!)).active).toBe("running");
  });

  test("other schedules, manual runs, paused chats and ordinary chats keep waiting", async () => {
    const ctx = await fixture();
    const task = await schedule(ctx);
    const other = await schedule(ctx);
    const ordinary = await chat(ctx);
    await park(ctx, ordinary);
    await fire(ctx, other.id);
    const otherChat = (await runs(ctx, other.id))[0]!.sessionId!;
    await park(ctx, otherChat);
    await fire(ctx, task.id, "manual");
    const manualChat = (await runs(ctx, task.id))[0]!.sessionId!;
    await park(ctx, manualChat);
    // A run from a manual start never replaces anything either.
    await fire(ctx, task.id, "manual");
    expect(await outcomes(ctx, task.id)).toEqual(["dispatched", "dispatched"]);

    await fire(ctx, task.id);
    const paused = (await runs(ctx, task.id))[2]!.sessionId!;
    await park(ctx, paused);
    await withWorkspaceSubjectSessionActivityRls(
      app.db,
      ctx.workspaceId,
      ctx.subjectId,
      async (tx) =>
        await mutateSessionControlInTransaction(tx, {
          accountId: ctx.accountId,
          workspaceId: ctx.workspaceId,
          sessionId: paused,
          actor: { type: "human", subjectId: ctx.subjectId },
          action: "pause",
          operationKey: crypto.randomUUID(),
        }),
    );
    await fire(ctx, task.id);
    expect(await outcomes(ctx, task.id)).toEqual(Array(4).fill("dispatched"));
    expect(await outcomes(ctx, other.id)).toEqual(["dispatched"]);
    for (const sessionId of [ordinary, otherChat, manualChat]) {
      expect(await chatState(sessionId)).toMatchObject({ active: "waiting_capacity", waiters: 1 });
    }
    expect((await chatState(paused)).active).toBe("recovering");
  });

  test("occurrences that race leave exactly the newest waiting, each older one skipped once", async () => {
    const ctx = await fixture();
    const task = await schedule(ctx);
    // Both started before either parked, so neither replaced the other.
    for (let occurrence = 0; occurrence < 4; occurrence += 1) await fire(ctx, task.id);
    const all = await runs(ctx, task.id);
    for (const run of all) await park(ctx, run.sessionId!);
    const results = await Promise.all(all.map((run) => replace(ctx, task.id, run.id)));
    expect(results.flatMap((result) => result.failures)).toEqual([]);
    expect(results.flatMap((result) => result.replaced).sort()).toEqual(
      all
        .slice(0, -1)
        .map((run) => run.id)
        .sort(),
    );
    expect(await outcomes(ctx, task.id)).toEqual([
      `skipped:${REPLACED}`,
      `skipped:${REPLACED}`,
      `skipped:${REPLACED}`,
      "dispatched",
    ]);
  });

  test("two occurrences firing at once over a waiting run never lose both", async () => {
    const ctx = await fixture();
    const task = await schedule(ctx);
    await fire(ctx, task.id);
    await park(ctx, (await runs(ctx, task.id))[0]!.sessionId!);
    await Promise.all([fire(ctx, task.id), fire(ctx, task.id)]);
    expect(await outcomes(ctx, task.id)).toEqual([
      `skipped:${REPLACED}`,
      "dispatched",
      "dispatched",
    ]);
    // Neither had parked yet; once they have, the next occurrence leaves one.
    for (const run of (await runs(ctx, task.id)).slice(1)) await park(ctx, run.sessionId!);
    await fire(ctx, task.id);
    expect((await outcomes(ctx, task.id)).filter((outcome) => outcome === "dispatched")).toEqual([
      "dispatched",
    ]);
    expect((await outcomes(ctx, task.id)).at(-1)).toBe("dispatched");
  });

  test("an occurrence arriving while the waiting run starts either replaces it or leaves it running", async () => {
    const ctx = await fixture();
    const seen = new Set<string>();
    for (let round = 0; round < 12; round += 1) {
      const task = await schedule(ctx);
      // The older run parks only after the newer one arrived.
      await fire(ctx, task.id);
      await fire(ctx, task.id);
      const waiting = (await runs(ctx, task.id))[0]!;
      await park(ctx, waiting.sessionId!, "sandbox");
      const newer = (await runs(ctx, task.id))[1]!;
      const [started, result] = await Promise.all([
        Bun.sleep(round).then(() => claim(ctx, waiting.sessionId!)),
        replace(ctx, task.id, newer.id),
      ]);
      expect(result.failures).toEqual([]);
      const [outcome] = await outcomes(ctx, task.id);
      const state = await chatState(waiting.sessionId!);
      if (started.claimed.action === "claimed") {
        seen.add("started");
        expect(result.replaced).toEqual([]);
        expect(outcome).toBe("dispatched");
        expect(state.active).toBe("running");
      } else {
        seen.add("replaced");
        expect(result.replaced).toEqual([waiting.id]);
        expect(outcome).toBe(`skipped:${REPLACED}`);
        expect(state.open).toBe(0);
      }
    }
    expect(seen.size).toBeGreaterThan(0);
  });

  test("when replacing fails, the older run keeps waiting and the new one still arrives", async () => {
    const ctx = await fixture();
    const task = await schedule(ctx);
    await fire(ctx, task.id);
    const first = (await runs(ctx, task.id))[0]!;
    await park(ctx, first.sessionId!);
    warnings.length = 0;
    await shared.admin.unsafe(`
      create function refuse_replaced_run() returns trigger language plpgsql as $$
      begin
        if new.error = '${REPLACED}' then raise exception 'refused by test'; end if;
        return new;
      end $$;
      create trigger refuse_replaced_run before update on scheduled_task_runs
        for each row execute function refuse_replaced_run();`);
    try {
      await fire(ctx, task.id);
    } finally {
      await shared.admin.unsafe(`drop trigger refuse_replaced_run on scheduled_task_runs;
        drop function refuse_replaced_run();`);
    }
    expect(await outcomes(ctx, task.id)).toEqual(["dispatched", "dispatched"]);
    expect(await chatState(first.sessionId!)).toMatchObject({
      active: "waiting_capacity",
      waiters: 1,
    });
    expect(warnings.splice(0)).toHaveLength(1);
    // The next occurrence tries again.
    await fire(ctx, task.id);
    expect((await outcomes(ctx, task.id))[0]).toBe(`skipped:${REPLACED}`);
  });
});

describe("a schedule that continues one chat", () => {
  for (const overlapPolicy of ["steer", "buffer_one", "skip"] as const) {
    test(`${overlapPolicy}: the newest occurrence takes the waiting run's place`, async () => {
      const ctx = await fixture();
      const sessionId = await idleChat(ctx);
      const task = await schedule(ctx, { targetSessionId: sessionId, overlapPolicy });
      for (let occurrence = 0; occurrence < 3; occurrence += 1) {
        await fire(ctx, task.id);
        await park(ctx, sessionId);
      }
      expect(await outcomes(ctx, task.id)).toEqual([
        `skipped:${REPLACED}`,
        `skipped:${REPLACED}`,
        "dispatched",
      ]);
      expect(await chatState(sessionId)).toEqual({
        status: "waiting_capacity",
        active: "waiting_capacity",
        waiters: 1,
        open: 1,
      });
    });
  }

  test("behind a person's waiting message only the newest occurrence stays pending", async () => {
    const ctx = await fixture();
    const sessionId = await chat(ctx);
    const personTurn = await park(ctx, sessionId);
    const task = await schedule(ctx, { targetSessionId: sessionId, overlapPolicy: "buffer_one" });
    const other = await schedule(ctx, { targetSessionId: sessionId, overlapPolicy: "buffer_one" });
    await fire(ctx, other.id);
    for (let occurrence = 0; occurrence < 3; occurrence += 1) await fire(ctx, task.id);
    expect(await outcomes(ctx, task.id)).toEqual([
      `skipped:${REPLACED}`,
      `skipped:${REPLACED}`,
      "dispatched",
    ]);
    expect(await outcomes(ctx, other.id)).toEqual(["dispatched"]);
    // The person's turn itself was never touched.
    const [turn] = await shared.admin<Array<{ status: string }>>`
      select status from session_turns where id = ${personTurn}`;
    expect(turn!.status).toBe("waiting_capacity");
    const updates = await shared.admin<Array<{ state: string }>>`
      select state from session_system_updates where session_id = ${sessionId}
        and kind = 'scheduled_occurrence' order by created_at`;
    expect(updates.map((update) => update.state)).toEqual([
      "pending",
      "superseded",
      "superseded",
      "pending",
    ]);
  });
});
