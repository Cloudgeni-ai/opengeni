import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { DEFAULT_SANDBOX_PLAN_LIMITS } from "@opengeni/config";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  createSession,
  getScheduledTask,
  getScheduledTaskBlockers,
  listSessionEvents,
  recordCardVerification,
  reviewScheduledTaskBlockers,
  sandboxCardTrialUsedUp,
  updateScheduledTask,
  type DbClient,
} from "@opengeni/db";
import type { ScheduledTask } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { reconcileExhaustedScheduledTasks } from "../src/scheduled-task-lifecycle";
import {
  decideScheduledTaskBlocker,
  deliverScheduledTaskBlockerNotice,
  type CardTrialUsedUp,
} from "../src/scheduled-task-blockers";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase;
let client: DbClient;
let workspace: { accountId: string; workspaceId: string; subjectId: string };
const bus = new MemoryEventBus();
const POSTED = "session.notification.posted";
const WITHDRAWN = "session.notification.withdrawn";

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("schedule-card-pause");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
  await shared.admin`insert into card_verification_gate_revisions (enabled, changed_by, reason)
    values (true, 'test', 'card pause test')`;
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** Each test has its own Free organization, its trial sandbox time used up. */
async function freeOrganization() {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Card pause",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Card pause",
    subjectId: `user:${crypto.randomUUID()}`,
  });
  workspace = access.workspaceGrants[0]!;
  // A host provisions its own organizations, which need no card.
  await shared.admin`update managed_accounts set external_source = null, external_id = null
    where id = ${workspace.accountId}`;
  await shared.admin`insert into organization_plans (account_id, plan_key, status)
    values (${workspace.accountId}, 'free', 'active')
    on conflict (account_id) do update set plan_key = 'free', status = 'active'`;
  await useSandboxSeconds(600);
}
beforeEach(freeOrganization);

async function useSandboxSeconds(seconds: number) {
  await shared.admin`insert into usage_events
    (account_id, workspace_id, event_type, quantity, unit, idempotency_key, occurred_at)
    values (${workspace.accountId}, ${workspace.workspaceId}, 'sandbox.warm_seconds', ${seconds},
      'seconds', ${crypto.randomUUID()}, now() - interval '2 days')`;
}

async function chat(): Promise<string> {
  const session = await createSession(client.db, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    initialMessage: "Hourly review",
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
  return session.id;
}

/** An automation that reuses one chat, or without one starts a new chat per run. */
async function automation(
  options: {
    sessionId?: string;
    onEvents?: boolean;
    schedule?: ScheduledTask["schedule"];
  } = {},
): Promise<ScheduledTask> {
  const created = await createScheduledTask(client.db, {
    ...workspace,
    name: "Hourly review",
    status: "active",
    schedule: options.onEvents
      ? { type: "manual" }
      : (options.schedule ?? { type: "interval", everySeconds: 3_600 }),
    temporalScheduleId: `schedule-${crypto.randomUUID()}`,
    runMode: options.sessionId ? "reusable_session" : "new_session_per_run",
    overlapPolicy: "skip",
    agentConfig: { prompt: "Review activity", resources: [], tools: [], metadata: {} },
    metadata: {},
    createdBy: { kind: "subject", subjectId: workspace.subjectId },
  });
  if (options.onEvents) {
    await shared.admin`insert into scheduled_task_event_settings (task_id, account_id, workspace_id)
      values (${created.id}, ${workspace.accountId}, ${workspace.workspaceId})`;
  }
  return options.sessionId
    ? await updateScheduledTask(client.db, workspace.workspaceId, created.id, {
        reusableSessionId: options.sessionId,
      })
    : created;
}

/** A settled run, as its turn's settlement records it; null for one that succeeded. */
async function settle(
  task: ScheduledTask,
  code: string | null = "sandbox_card_required",
  options: { sessionId?: string; event?: boolean } = {},
) {
  await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`
      insert into scheduled_task_runs (id, account_id, workspace_id, task_id, status, trigger_type,
        action_kind, fired_at, completed_at, created_at, session_id, error, turn_failure)
      values (${crypto.randomUUID()}, ${task.accountId}, ${task.workspaceId}, ${task.id},
        ${code ? "failed" : "succeeded"}, ${options.event ? "event" : "scheduled"}, 'agent_turn',
        now(), now(), clock_timestamp(), ${options.sessionId ?? null},
        ${code ? "scheduled_turn_failed" : null},
        ${code ? sql.json({ code, recoveryHint: "user" }) : null})`;
  });
}

const usedUp: CardTrialUsedUp = (input) =>
  sandboxCardTrialUsedUp(client.db, {
    ...input,
    limits: DEFAULT_SANDBOX_PLAN_LIMITS,
    subscriptionPlansEnabled: true,
  });

const synced: string[] = [];
const errors: string[] = [];
async function review(cardTrialUsedUp: CardTrialUsedUp | null = usedUp) {
  await reconcileExhaustedScheduledTasks({
    db: client.db,
    sync: async (task) => {
      synced.push(task.id);
    },
    bus,
    observability: { error: (message) => errors.push(message) },
    ...(cardTrialUsedUp ? { cardTrialUsedUp } : {}),
  });
}

/** How an API from before this pause reviews a schedule. */
async function reviewAsEarlierApi(task: ScheduledTask) {
  await reviewScheduledTaskBlockers(client.db, workspace.workspaceId, task.id, (facts) =>
    decideScheduledTaskBlocker(facts),
  );
  await deliverScheduledTaskBlockerNotice({ db: client.db, bus }, workspace.workspaceId, task.id);
}

async function notices(sessionId: string) {
  const events = await listSessionEvents(client.db, workspace.workspaceId, sessionId);
  return events
    .filter((event) => event.type === POSTED || event.type === WITHDRAWN)
    .map((event) => ({ type: event.type, payload: event.payload as Record<string, unknown> }));
}
async function noticeTypes(sessionId: string) {
  return (await notices(sessionId)).map((event) => event.type);
}
async function status(task: ScheduledTask) {
  return (await getScheduledTask(client.db, workspace.workspaceId, task.id))?.status;
}
async function blocker(task: ScheduledTask) {
  return (await getScheduledTaskBlockers(client.db, workspace.workspaceId, [task.id])).get(task.id);
}
async function ownerInbox(task: ScheduledTask) {
  return await shared.admin<{ title: string; body: string; status: string }[]>`
    select title, body, status from opengeni_private.inbox_items
    where source_key like ${`scheduled-task-blocker:${task.id}:%`} order by created_at`;
}
async function verifyCard() {
  await recordCardVerification(client.db, {
    accountId: workspace.accountId,
    subjectId: workspace.subjectId,
    provider: "stripe:test",
    customerId: "cus_test",
    paymentMethodId: `pm_${crypto.randomUUID()}`,
    setupIntentId: `seti_${crypto.randomUUID()}`,
    setupIntentCreatedAt: new Date(),
    fingerprint: crypto.randomUUID(),
    brand: "visa",
    last4: "4242",
    numberEntered: true,
  });
}

test("the third run in a row refused for want of a card pauses the automation, with one notice", async () => {
  const sessionId = await chat();
  const task = await automation({ sessionId });
  for (let failure = 1; failure <= 2; failure += 1) {
    await settle(task);
    await review();
    expect([failure, await status(task), await notices(sessionId)]).toEqual([
      failure,
      "active",
      [],
    ]);
  }
  synced.length = 0;
  await settle(task);
  await review();
  expect(await status(task)).toBe("paused");
  // The same pass stops Temporal from firing it.
  expect(synced.filter((id) => id === task.id)).toHaveLength(1);
  expect(await blocker(task)).toMatchObject({ state: "paused", reason: "sandbox_card_required" });
  const posted = await notices(sessionId);
  expect(posted).toMatchObject([{ type: POSTED, payload: { title: "Schedule paused itself" } }]);
  expect(String(posted[0]?.payload.body)).toContain(
    "its free sandbox time was used up. The organization's owner can verify one on the web, under Billing in the organization settings. Then resume the automation.",
  );
  await review();
  expect(await notices(sessionId)).toHaveLength(1);

  // Resumed: the notice goes and counting starts again.
  await updateScheduledTask(client.db, workspace.workspaceId, task.id, { status: "active" });
  await review();
  expect(await noticeTypes(sessionId)).toEqual([POSTED, WITHDRAWN]);
  for (let failure = 1; failure <= 2; failure += 1) {
    await settle(task);
    await review();
    expect([failure, await status(task)]).toEqual([failure, "active"]);
  }
  await settle(task);
  await review();
  expect(await status(task)).toBe("paused");
  expect(await noticeTypes(sessionId)).toEqual([POSTED, WITHDRAWN, POSTED]);
});

test("a success or another failure starts the count again", async () => {
  for (const between of [null, "codex_usage_limit_reached"]) {
    const task = await automation({ sessionId: await chat() });
    for (const code of ["sandbox_card_required", "sandbox_card_required", between]) {
      await settle(task, code);
      await review();
    }
    for (let failure = 1; failure <= 2; failure += 1) {
      await settle(task);
      await review();
      expect([between, failure, await status(task)]).toEqual([between, failure, "active"]);
    }
    await settle(task);
    await review();
    expect([between, await status(task)]).toEqual([between, "paused"]);
  }
});

test("an automation started by events, in a new chat per run, pauses with one open notice", async () => {
  const task = await automation({ onEvents: true });
  const chats = [await chat(), await chat(), await chat()];
  for (const sessionId of chats) {
    await settle(task, "sandbox_card_required", { sessionId, event: true });
    await review();
  }
  expect(await status(task)).toBe("paused");
  // Told of the first failure; that notice goes before the pause is told.
  expect(await Promise.all(chats.map(noticeTypes))).toEqual([[POSTED, WITHDRAWN], [], [POSTED]]);
  const [last] = await notices(chats[2]!);
  expect(last?.payload).toMatchObject({ title: "Schedule paused itself" });
  expect(String(last?.payload.body)).toContain(
    "Events that arrive while it is paused aren't handled.",
  );
  expect((await ownerInbox(task)).filter((item) => item.status === "open")).toEqual([]);
});

test("a daily automation told of its first failure pauses at the third, leaving only the new notice", async () => {
  const task = await automation({
    schedule: { type: "calendar", hour: 7, minute: 0, timeZone: "UTC" },
  });
  const chats = [await chat(), await chat(), await chat()];
  for (const sessionId of chats) {
    expect(await status(task)).toBe("active");
    await settle(task, "sandbox_card_required", { sessionId });
    await review();
  }
  // Within one pass: the first notice goes, the pause is told, and nothing is left behind.
  expect(await status(task)).toBe("paused");
  expect(await Promise.all(chats.map(noticeTypes))).toEqual([[POSTED, WITHDRAWN], [], [POSTED]]);
  expect(await ownerInbox(task)).toEqual([]);
});

test("an owner told in the inbox of the first failure is told there of the pause too", async () => {
  // An Only me automation is never named in the shared chat it runs in.
  for (const onEvents of [false, true]) {
    const sessionId = await chat();
    const task = await automation({
      sessionId,
      onEvents,
      schedule: { type: "calendar", hour: 7, minute: 0, timeZone: "UTC" },
    });
    await shared.admin`update scheduled_tasks set visibility = 'user_private' where id = ${task.id}`;
    for (let failure = 1; failure <= 3; failure += 1) {
      await settle(task, "sandbox_card_required", { sessionId, event: onEvents });
      await review();
      const open = (await ownerInbox(task)).filter((item) => item.status === "open");
      expect([onEvents, failure, open]).toMatchObject([
        onEvents,
        failure,
        [{ title: failure < 3 ? "Automation needs attention" : "Automation paused itself" }],
      ]);
    }
    expect(await status(task)).toBe("paused");
    expect(await notices(sessionId)).toEqual([]);
  }
});

test("a notice in an earlier run's chat goes before the pause is told in the latest one", async () => {
  const task = await automation({ onEvents: true });
  const chats = [await chat(), await chat(), await chat(), await chat()];
  const fail = (sessionId: string) =>
    settle(task, "sandbox_card_required", { sessionId, event: true });
  for (const sessionId of chats.slice(0, 3)) await fail(sessionId);
  // The earlier API tells the owner of the failures and leaves it running.
  await reviewAsEarlierApi(task);
  expect(await noticeTypes(chats[2]!)).toEqual([POSTED]);
  expect(await status(task)).toBe("active");
  // It reviewed the third failure, so the next one pauses.
  await fail(chats[3]!);
  await review();
  expect(await status(task)).toBe("paused");
  expect(await noticeTypes(chats[2]!)).toEqual([POSTED, WITHDRAWN]);
  expect(await noticeTypes(chats[3]!)).toEqual([POSTED]);
  // The earlier API leaves the pause and its notice alone.
  await reviewAsEarlierApi(task);
  expect(await status(task)).toBe("paused");
  expect(await noticeTypes(chats[3]!)).toEqual([POSTED]);
});

test("trial time left, a verified card, a paid plan or no card rule: told, never paused", async () => {
  const cases: Record<string, () => Promise<unknown>> = {
    "time left": () =>
      shared.admin`delete from usage_events where account_id = ${workspace.accountId}`,
    "verified card": verifyCard,
    "paid plan": () =>
      shared.admin`update organization_plans set plan_key = 'pro' where account_id = ${workspace.accountId}`,
    "provisioned by a host": () =>
      shared.admin`update managed_accounts set external_source = 'host:product'
        where id = ${workspace.accountId}`,
  };
  for (const [name, change] of Object.entries(cases)) {
    await freeOrganization();
    const sessionId = await chat();
    const task = await automation({ sessionId });
    await change();
    for (let failure = 0; failure < 4; failure += 1) {
      await settle(task);
      await review();
    }
    expect([name, await status(task)]).toEqual([name, "active"]);
    expect([name, await notices(sessionId)]).toMatchObject([
      name,
      [{ type: POSTED, payload: { title: "Schedule needs attention" } }],
    ]);
  }
});

test("an unreadable state, or a caller that can't ask, tells the owner without pausing", async () => {
  for (const ask of [() => Promise.reject(new Error("connection lost")), null]) {
    const sessionId = await chat();
    const task = await automation({ sessionId });
    for (let failure = 0; failure < 3; failure += 1) await settle(task);
    errors.length = 0;
    await review(ask);
    expect(errors).toHaveLength(ask ? 1 : 0);
    expect(await status(task)).toBe("active");
    expect(await noticeTypes(sessionId)).toEqual([POSTED]);
    // Read again at the next failure.
    await settle(task);
    await review();
    expect(await status(task)).toBe("paused");
  }
});

test("what changes while the trial time is read wins: a resume, an edit, a success, another owner", async () => {
  const changes: Record<string, (task: ScheduledTask) => Promise<unknown>> = {
    resumed: async (task) => {
      await updateScheduledTask(client.db, workspace.workspaceId, task.id, { status: "paused" });
      await updateScheduledTask(client.db, workspace.workspaceId, task.id, { status: "active" });
    },
    edited: (task) =>
      updateScheduledTask(client.db, workspace.workspaceId, task.id, { name: "Renamed" }),
    "a run succeeded": (task) => settle(task, null),
    "another owner": (task) =>
      shared.admin`update scheduled_tasks set owner_subject_id = ${`user:${crypto.randomUUID()}`}
        where id = ${task.id}`,
  };
  for (const [name, change] of Object.entries(changes)) {
    const task = await automation({ sessionId: await chat() });
    for (let failure = 0; failure < 3; failure += 1) await settle(task);
    await review(async (input) => {
      expect(input).toEqual({ accountId: workspace.accountId, subjectId: workspace.subjectId });
      const answer = await usedUp(input);
      await change(task);
      return answer;
    });
    expect([name, await status(task)]).toEqual([name, "active"]);
  }
});

test("APIs that review the third failure at the same moment pause and tell once", async () => {
  const sessionId = await chat();
  const task = await automation({ sessionId });
  for (let failure = 0; failure < 3; failure += 1) await settle(task);
  await Promise.all(Array.from({ length: 4 }, () => review()));
  await review();
  expect(await status(task)).toBe("paused");
  expect(await noticeTypes(sessionId)).toEqual([POSTED]);
});
