import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import postgres from "postgres";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  createSession,
  listInboxEntries,
  readInboxNoticeOutcome,
  registerNativePushDevice,
  updateInboxItemAttention,
  type DbClient,
  type InboxItemRow,
} from "../src/index";
import { capacityWaitNotificationPayload } from "../src/capacity-wait-attention";
import type { ScheduledTaskRunMode } from "@opengeni/contracts";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "../src/canonical-human-identities";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { OWNER_TRIGGER_GUARD_PREFIX } from "../src/runtime-posture/maintenance-probes";

// 1954-1957: a schedule's repeated notes collapse to one current note per
// schedule, the replaced ones stay listed on it, an unread repeat alerts no
// phone, and every inbox change hints its recipient's open apps.

const COLUMNS = "1954_inbox_schedule_thread_columns.sql";
const INDEX = "1955_inbox_items_thread_idx.sql";
const STRANDED_INDEX = "1956_inbox_items_thread_stranded_idx.sql";
const MIGRATION = "1957_inbox_schedule_threads_and_live_counts.sql";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

setDefaultTimeout(60_000);

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("inbox-schedule-threads");
  if (!owned) {
    if (requireRealDatabase)
      throw new Error("inbox schedule threads PostgreSQL fixture is unavailable");
    return;
  }
  // As in production: the NOSUPERUSER NOBYPASSRLS owner runs the triggers
  // under FORCE RLS, and the application role writes events and reads items.
  await migrate(owned.ownerUrl);
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 4, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
}, 60_000);

const db = () => client!.db;

/** A signed-in person with the phone app, who gets agent notifications, and their workspace. */
async function person(label: string) {
  const userId = crypto.randomUUID();
  const subjectId = `user:${userId}`;
  await owned!.admin`
    insert into auth_users (id, name, email, email_verified)
    values (${userId}, ${`Thread ${label}`}, ${`thread-${userId}@example.test`}, true)`;
  await owned!.admin`
    insert into auth_identities (id, user_id, account_id, provider_id, created_at, updated_at)
    values (${crypto.randomUUID()}, ${userId}, ${userId}, 'credential', now(), now())`;
  await ensureCanonicalHumanIdentityForAuthUser(db(), userId);
  await synchronizeCanonicalHumanLoginBindings(db(), userId);
  const projection = await getCanonicalHumanIdentityProjection(db(), userId);
  const binding = await getCanonicalHumanExactLoginBindingForAuthUser(db(), {
    authUserId: userId,
    providerId: "credential",
  });
  const authSessionId = crypto.randomUUID();
  await owned!.admin`
    insert into auth_sessions (
      id, user_id, token, expires_at, user_agent,
      identity_id, identity_revision, auth_revision, login_binding_id, login_binding_revision
    ) values (
      ${authSessionId}, ${userId}, ${crypto.randomUUID()}, now() + interval '7 days',
      'OpenGeni app (iOS)', ${projection.activeIdentity.id},
      ${projection.activeIdentity.identityRevision}, ${projection.activeIdentity.authRevision},
      ${binding.id}, ${binding.revision}
    )`;
  const access = await bootstrapWorkspace(db(), {
    accountExternalSource: "inbox-threads",
    accountExternalId: `account:${label}:${crypto.randomUUID()}`,
    accountName: `Thread ${label}`,
    workspaceExternalSource: "inbox-threads",
    workspaceExternalId: `workspace:${label}:${crypto.randomUUID()}`,
    workspaceName: `Thread ${label}`,
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const token = crypto.randomUUID().replaceAll("-", "").repeat(2);
  await registerNativePushDevice(db(), {
    authSessionId,
    platform: "ios",
    appId: "ai.opengeni.app",
    environment: "development",
    token,
    rules: ["needs_input", "reply_ready", "failed", "agent"],
  });
  return { scope, subjectId, authSessionId, token };
}

type Person = Awaited<ReturnType<typeof person>>;

async function chat(owner: Person, label: string) {
  return await createSession(db(), {
    ...owner.scope,
    initialMessage: `initial ${label}`,
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: owner.subjectId, label: "Owner" },
    createdByContext: { label: "Owner" },
  });
}

async function schedule(owner: Person, runMode: ScheduledTaskRunMode, targetSessionId?: string) {
  return await createScheduledTask(db(), {
    ...owner.scope,
    name: `daily ${runMode}`,
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `inbox-thread-${crypto.randomUUID()}`,
    runMode,
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Check the deploys", resources: [], tools: [], metadata: {} },
    createdBy: { kind: "subject", subjectId: owner.subjectId, label: "Owner" },
    ...(targetSessionId ? { targetSessionId } : {}),
    metadata: {},
  });
}

/**
 * A run of the task in the chat, and its turn working for the owner (or a
 * person's own turn when `taskId` is null). Fixture rows: triggers off.
 */
async function turn(
  owner: Person,
  sessionId: string,
  taskId: string | null,
  options: { recordRunSession?: boolean; runId?: string; triggerType?: string } = {},
) {
  const turnId = crypto.randomUUID();
  const runId = taskId ? (options.runId ?? crypto.randomUUID()) : null;
  await owned!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    if (taskId) {
      await tx`
        insert into scheduled_task_runs (id, task_id, trigger_type, status, account_id, workspace_id,
          session_id)
        values (${runId}, ${taskId}, ${options.triggerType ?? "scheduled"}, 'succeeded',
          ${owner.scope.accountId},
          ${owner.scope.workspaceId}, ${options.recordRunSession === false ? null : sessionId})`;
    }
    await tx`
      insert into session_turns (id, account_id, workspace_id, session_id,
        trigger_event_id, temporal_workflow_id, status, source, position, prompt, model,
        reasoning_effort, latency_mode, sandbox_backend, initiating_human_subject_id,
        scheduled_task_run_id, initiator_kind, initiator_subject_id, initiator_context, finished_at)
      values (${turnId}, ${owner.scope.accountId}, ${owner.scope.workspaceId}, ${sessionId},
        gen_random_uuid(), ${`thread-${turnId}`}, 'completed', ${taskId ? "scheduled_task" : "user"},
        (select coalesce(max(position), 0) + 1 from session_turns where session_id = ${sessionId}),
        'go', 'scripted-model', 'medium', 'standard', 'none', ${owner.subjectId}, ${runId},
        ${taskId ? "service" : "subject"}, ${taskId ? "scheduler" : owner.subjectId},
        ${tx.json(taskId ? { scheduledTaskId: taskId, scheduledTaskRunId: runId } : {})}, now())`;
  });
  return turnId;
}

/** A run of a one-chat-per-run task in the chat the scheduler started for it, and its turn. */
async function run(owner: Person, taskId: string, label: string, triggerType = "scheduled") {
  const runId = crypto.randomUUID();
  const session = await createSession(db(), {
    ...owner.scope,
    initialMessage: `run ${label}`,
    resources: [],
    metadata: { scheduledTaskId: taskId, scheduledTaskRunId: runId },
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
    createdBy: { kind: "service", subjectId: "scheduler", label: "OpenGeni scheduler" },
    createdByContext: { scheduledTaskId: taskId, scheduledTaskRunId: runId },
  });
  const turnId = await turn(owner, session.id, taskId, { runId, triggerType });
  return { chat: session, turnId };
}

async function note(
  owner: Person,
  sessionId: string,
  turnId: string | null,
  payload: {
    key: string;
    title: string;
    body?: string;
    recipientSubjectId?: string;
    urgency?: "normal" | "time_sensitive";
  },
) {
  await appendSessionEvents(db(), owner.scope.workspaceId, sessionId, [
    {
      type: "session.notification.posted",
      payload: { body: "", ...payload },
      ...(turnId ? { turnId } : {}),
    },
  ]);
}

async function openNotes(owner: Person) {
  return (
    await listInboxEntries(db(), { accountId: owner.scope.accountId, subjectId: owner.subjectId })
  ).filter((item): item is InboxItemRow => item.kind === "notification");
}

async function agentPushes(owner: Person) {
  const rows = await owned!.admin<Array<{ payload: Record<string, unknown> }>>`
    select payload from opengeni_private.native_push_deliveries
    where auth_session_id = ${owner.authSessionId} and rule = 'agent'
    order by created_at, id`;
  return rows.map((row) => row.payload);
}

async function storedItem(id: string) {
  const [row] = await owned!.admin<
    Array<{ status: string; superseded_by_item_id: string | null; thread_key: string | null }>
  >`select status, superseded_by_item_id, thread_key from opengeni_private.inbox_items
    where id = ${id}`;
  return row!;
}

/** Claims every push due, as the dispatcher does, and returns this person's. */
async function claimDue(owner: Person) {
  const claimId = crypto.randomUUID();
  const mine: Array<{ id: string; title: string }> = [];
  for (;;) {
    const rows = await owned!.admin<
      Array<{ delivery_id: string; token: string; payload: { title?: string } }>
    >`select delivery_id, token, payload
      from opengeni_private.claim_native_push_deliveries_v2(${claimId}::uuid, 100, 60)`;
    if (rows.length === 0) return { claimId, mine };
    for (const row of rows) {
      if (row.token === owner.token) mine.push({ id: row.delivery_id, title: row.payload.title! });
    }
  }
}

async function settle(claimId: string, deliveryId: string, outcome: "delivered" | "retry") {
  await owned!.admin`select opengeni_private.settle_native_push_delivery_v1(
    ${claimId}::uuid, ${deliveryId}::uuid, ${outcome}, ${outcome === "retry" ? "timeout" : null}, 3600)`;
}

describe("1954-1957 a schedule's notes collapse to one current note", () => {
  test("the projection trigger function refuses other owners' tables whatever the order with 1968", async () => {
    // A database that ran 1968 before this file gets the function as written
    // here, and 1968 never runs again: so it is written already wrapped,
    // exactly as 1968 wraps it and role provisioning checks for.
    const source = await Bun.file(new URL(`../drizzle/${MIGRATION}`, import.meta.url)).text();
    const body = source
      .split("FUNCTION opengeni_private.project_inbox_for_session_event_v1()")[1]!
      .split("AS $_$")[1]!
      .split("$_$;")[0]!;
    expect(body.startsWith(OWNER_TRIGGER_GUARD_PREFIX)).toBe(true);
    expect(body.slice(OWNER_TRIGGER_GUARD_PREFIX.length)).toStartWith("\nDECLARE\n");
    expect(body).toEndWith("END;\nEND\n");
  });

  test("adds columns, then the thread indexes concurrently, then reads them, all rolling", async () => {
    if (!client) return;
    const columns = await Bun.file(new URL(`../drizzle/${COLUMNS}`, import.meta.url)).text();
    expect(columns).toStartWith("-- deployment-mode: rolling");
    expect(columns).not.toMatch(/CREATE\s+(OR\s+REPLACE\s+)?(FUNCTION|TRIGGER)|INDEX|\bDO\b/i);
    // Existing rows, and rows the previous writer adds before 1957, keep a
    // null `thread_aware`: the default comes with the new writer.
    expect(columns).not.toMatch(/ADD COLUMN thread_aware boolean DEFAULT/i);
    expect(columns).not.toMatch(/thread_aware SET DEFAULT/i);
    for (const file of [INDEX, STRANDED_INDEX]) {
      const index = await Bun.file(new URL(`../drizzle/${file}`, import.meta.url)).text();
      expect(index.split("\n").slice(0, 3)).toEqual([
        "-- deployment-mode: rolling",
        "-- opengeni:concurrent-index lock-timeout=5s",
        "-- opengeni:pre-release",
      ]);
      expect(index).toMatch(/CREATE INDEX CONCURRENTLY IF NOT EXISTS/);
    }
    const source = await Bun.file(new URL(`../drizzle/${MIGRATION}`, import.meta.url)).text();
    expect(source).toStartWith("-- deployment-mode: rolling");
    expect(source).toMatch(/ALTER COLUMN thread_aware SET DEFAULT true/);
    expect(source).not.toMatch(/\bDROP\s+(TABLE|COLUMN|FUNCTION|INDEX)\b/i);
    expect(source).not.toMatch(/CREATE\s+(UNIQUE\s+)?INDEX|ADD\s+COLUMN/i);
  });

  test("each run's note replaces the last one, which stays listed on it; a repeat alerts no phone", async () => {
    if (!client) return;
    const owner = await person("daily");
    const task = await schedule(owner, "new_session_per_run");
    const ids: string[] = [];
    for (const [index, title] of ["Deploys OK", "Deploys OK", "Deploy failed: api"].entries()) {
      const runChat = await chat(owner, `run ${index}`);
      await note(owner, runChat.id, await turn(owner, runChat.id, task.id), {
        key: `daily-${index}`,
        title,
        body: "",
      });
      const open = await openNotes(owner);
      expect(open).toHaveLength(1);
      ids.push(open[0]!.id);
    }
    const [current] = await openNotes(owner);
    expect(current!.title).toBe("Deploy failed: api");
    expect(current!.thread).toMatchObject({ key: `schedule:${task.id}`, earlierCount: 2 });
    expect(current!.thread!.earlier.map((earlier) => earlier.title)).toEqual([
      "Deploys OK",
      "Deploys OK",
    ]);
    expect(current!.thread!.earlier[0]!.id).toBe(ids[1]!);
    // Each note was replaced by the next one; none is gone.
    expect(await storedItem(ids[0]!)).toEqual({
      status: "resolved",
      superseded_by_item_id: ids[1]!,
      thread_key: `schedule:${task.id}`,
    });
    expect(await storedItem(ids[1]!)).toEqual({
      status: "resolved",
      superseded_by_item_id: current!.id,
      thread_key: `schedule:${task.id}`,
    });
    // The first alerts; the repeat does not; the change does, replacing it on the phone.
    const pushes = await agentPushes(owner);
    expect(pushes.map((push) => push.title)).toEqual(["Deploys OK", "Deploy failed: api"]);
    expect(pushes.every((push) => push.collapseKey === `schedule:${task.id}`)).toBe(true);

    // The history reads only replaced notes, newest first, through the thread index.
    const plan = await owned!.admin.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      return await tx<Array<{ "QUERY PLAN": string }>>`
        explain select replaced.id from opengeni_private.inbox_items replaced
        where replaced.account_id = ${owner.scope.accountId}
          and replaced.recipient_subject_id = ${owner.subjectId}
          and replaced.thread_key = ${`schedule:${task.id}`}
          and replaced.status = 'resolved'
          and replaced.superseded_by_item_id is not null
        order by replaced.created_at desc limit 20`;
    });
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "Index Scan using inbox_items_thread_idx",
    );
  });

  test("one run's notes stay side by side, in its own chat as in a reused one", async () => {
    if (!client) return;
    const owner = await person("same-run");
    const perRun = await schedule(owner, "new_session_per_run");
    const { chat: runChat, turnId: first } = await run(owner, perRun.id, "per run");
    await note(owner, runChat.id, first, { key: "a", title: "First finding" });
    await note(owner, runChat.id, first, { key: "b", title: "Second finding" });
    // A later turn of the same run's chat (the person answered it) is the same run.
    await note(owner, runChat.id, await turn(owner, runChat.id, null), {
      key: "c",
      title: "Follow-up",
    });
    expect((await openNotes(owner)).map((open) => open.title).sort()).toEqual([
      "First finding",
      "Follow-up",
      "Second finding",
    ]);
    expect(
      (await openNotes(owner)).every((open) => open.thread?.key === `schedule:${perRun.id}`),
    ).toBe(true);

    const reused = await chat(owner, "reused");
    const reusable = await schedule(owner, "reusable_session", reused.id);
    const one = await turn(owner, reused.id, reusable.id);
    await note(owner, reused.id, one, { key: "x", title: "Monday" });
    await note(owner, reused.id, one, { key: "y", title: "Monday too" });
    // The person's own turn in the reused chat is not the schedule's.
    await note(owner, reused.id, await turn(owner, reused.id, null), {
      key: "mine",
      title: "Mine",
    });
    // The next run replaces the earlier run's notes only.
    await note(owner, reused.id, await turn(owner, reused.id, reusable.id), {
      key: "z",
      title: "Tuesday",
    });
    const titles = (await openNotes(owner)).map((open) => open.title).sort();
    expect(titles).toEqual(["First finding", "Follow-up", "Mine", "Second finding", "Tuesday"]);
    const tuesday = (await openNotes(owner)).find((open) => open.title === "Tuesday")!;
    expect(tuesday.thread!.earlierCount).toBe(2);
  });

  test("a connection card and a person's own notes never join a thread", async () => {
    if (!client) return;
    const owner = await person("cards");
    const task = await schedule(owner, "new_session_per_run");
    const first = await chat(owner, "first");
    const firstTurn = await turn(owner, first.id, task.id);
    await note(owner, first.id, firstTurn, {
      key: "connection-card:github",
      title: "Connect GitHub",
    });
    await note(owner, first.id, firstTurn, { key: "report", title: "Report 1" });
    const own = await chat(owner, "own");
    await note(owner, own.id, await turn(owner, own.id, null), { key: "mine", title: "Mine" });
    const second = await chat(owner, "second");
    await note(owner, second.id, await turn(owner, second.id, task.id), {
      key: "report",
      title: "Report 2",
    });
    const open = await openNotes(owner);
    expect(open.map((entry) => entry.title).sort()).toEqual(["Connect GitHub", "Mine", "Report 2"]);
    expect(open.find((entry) => entry.title === "Connect GitHub")!.thread).toBeNull();
    expect(open.find((entry) => entry.title === "Mine")!.thread).toBeNull();
  });

  test("a note from before the thread, in an earlier run's chat, is replaced too", async () => {
    if (!client) return;
    const owner = await person("legacy");
    const task = await schedule(owner, "new_session_per_run");
    const old = await chat(owner, "old");
    await note(owner, old.id, await turn(owner, old.id, task.id), { key: "k", title: "Old" });
    const [legacy] = await openNotes(owner);
    // As the previous release left it: no thread recorded.
    await owned!.admin`
      update opengeni_private.inbox_items
      set thread_key = null, posted_turn_id = null, thread_aware = null
      where id = ${legacy!.id}`;
    const next = await chat(owner, "next");
    await note(owner, next.id, await turn(owner, next.id, task.id), { key: "k", title: "New" });
    const open = await openNotes(owner);
    expect(open.map((entry) => entry.title)).toEqual(["New"]);
    expect(await storedItem(legacy!.id)).toMatchObject({
      status: "resolved",
      superseded_by_item_id: open[0]!.id,
    });
  });

  test("a note posted without a turn since threads began is never replaced", async () => {
    if (!client) return;
    const owner = await person("turnless");
    const task = await schedule(owner, "new_session_per_run");
    const first = await run(owner, task.id, "blocked");
    // As the scheduler's blocker notices are posted: into the run's chat, with no turn.
    await note(owner, first.chat.id, null, { key: "blocked", title: "Schedule is blocked" });
    const second = await run(owner, task.id, "next");
    await note(owner, second.chat.id, second.turnId, { key: "report", title: "Report" });
    expect((await openNotes(owner)).map((open) => open.title).sort()).toEqual([
      "Report",
      "Schedule is blocked",
    ]);

    // A blocker notice from before threads stays too: it clears with its blocker.
    await note(owner, first.chat.id, null, {
      key: `schedule-${task.id}`,
      title: "Schedule needs attention",
    });
    const blocker = (await openNotes(owner)).find(
      (open) => open.title === "Schedule needs attention",
    )!;
    await owned!.admin`
      update opengeni_private.inbox_items set thread_aware = null where id = ${blocker.id}`;
    const third = await run(owner, task.id, "retry");
    await note(owner, third.chat.id, third.turnId, { key: "report", title: "Report again" });
    expect((await openNotes(owner)).map((open) => open.title).sort()).toEqual([
      "Report again",
      "Schedule is blocked",
      "Schedule needs attention",
    ]);
  });

  test("a late note from an older run is listed under the newer run's note and alerts nothing, unless time-sensitive", async () => {
    if (!client) return;
    const owner = await person("late");
    const task = await schedule(owner, "new_session_per_run");
    // Two occurrences overlap: the older run started first but reports last.
    const older = await run(owner, task.id, "older");
    const newer = await run(owner, task.id, "newer");
    await note(owner, newer.chat.id, newer.turnId, { key: "r", title: "Deploy OK" });
    await note(owner, older.chat.id, older.turnId, { key: "r", title: "Deploy failed" });
    const open = await openNotes(owner);
    expect(open.map((entry) => entry.title)).toEqual(["Deploy OK"]);
    expect(open[0]!.thread!.earlierCount).toBe(1);
    expect(open[0]!.thread!.earlier.map((earlier) => earlier.title)).toEqual(["Deploy failed"]);
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual(["Deploy OK"]);

    // The next run replaces it as usual, with the late one still counted.
    const next = await run(owner, task.id, "next");
    await note(owner, next.chat.id, next.turnId, { key: "r", title: "Deploy OK, verified" });
    const [latest] = await openNotes(owner);
    expect(latest!.title).toBe("Deploy OK, verified");
    expect(latest!.thread!.earlierCount).toBe(2);

    // A late time-sensitive note still breaks through and alerts.
    const slow = await run(owner, task.id, "slow");
    const fast = await run(owner, task.id, "fast");
    await note(owner, fast.chat.id, fast.turnId, { key: "r", title: "All clear" });
    await note(owner, slow.chat.id, slow.turnId, {
      key: "r",
      title: "Outage",
      urgency: "time_sensitive",
    });
    expect((await openNotes(owner)).map((entry) => entry.title)).toEqual(["Outage"]);
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual([
      "Deploy OK",
      "Deploy OK, verified",
      "All clear",
      "Outage",
    ]);
  });

  test("every open note of a thread lists the thread's whole history, past the 20 shown", async () => {
    if (!client) return;
    const owner = await person("split-history");
    const task = await schedule(owner, "new_session_per_run");
    const older = await run(owner, task.id, "older");
    for (let day = 0; day < 21; day += 1) {
      const daily = await run(owner, task.id, `day ${day}`);
      await note(owner, daily.chat.id, daily.turnId, { key: "a", title: `Report ${day}` });
    }
    // Today's run replaces the 21 earlier reports, then posts a second finding.
    const today = await run(owner, task.id, "today");
    await note(owner, today.chat.id, today.turnId, { key: "a", title: "Report today" });
    await note(owner, today.chat.id, today.turnId, { key: "b", title: "Also today" });
    // An overlapping older run reports late: it is filed under one of today's notes.
    await note(owner, older.chat.id, older.turnId, { key: "b", title: "Late report" });
    const open = await openNotes(owner);
    expect(open.map((entry) => entry.title).sort()).toEqual(["Also today", "Report today"]);
    // 22 replaced notes in all, whichever open note each is filed under.
    expect(open.map((entry) => entry.thread!.earlierCount)).toEqual([22, 22]);
    expect(open.every((entry) => entry.thread!.earlier.length === 20)).toBe(true);

    // Dismissing one of them takes nothing from the thread's history.
    const [smaller] = await owned!.admin<{ id: string }[]>`
      select id from opengeni_private.inbox_items
      where id in ${owned!.admin(open.map((entry) => entry.id))}
      order by coalesce(thread_earlier_count, 0) limit 1`;
    await owned!.admin`
      select opengeni_private.update_inbox_item_attention_v1(${smaller!.id}::uuid,
        ${owner.scope.accountId}::uuid, ${owner.subjectId}, false, false, null, true)`;
    const [left] = await openNotes(owner);
    expect(left!.id).not.toBe(smaller!.id);
    expect(left!.thread!.earlierCount).toBe(22);

    // Past 1000 the total reads 1000, as it does before and after a dismissal.
    await owned!.admin`
      update opengeni_private.inbox_items set thread_earlier_count = 1500
      where id = ${left!.id}::uuid`;
    expect((await openNotes(owner))[0]!.thread!.earlierCount).toBe(1000);
  });

  test("a run between a late time-sensitive note and the newer run it replaced can't bury it", async () => {
    if (!client) return;
    const owner = await person("late-between");
    const task = await schedule(owner, "new_session_per_run");
    // Three overlapping runs report in reverse order.
    const first = await run(owner, task.id, "first");
    const second = await run(owner, task.id, "second");
    const third = await run(owner, task.id, "third");
    await note(owner, third.chat.id, third.turnId, { key: "r", title: "Deploy OK" });
    await note(owner, first.chat.id, first.turnId, {
      key: "r",
      title: "Outage",
      urgency: "time_sensitive",
    });
    await note(owner, second.chat.id, second.turnId, { key: "r", title: "Deploy OK, slow" });
    const open = await openNotes(owner);
    expect(open.map((entry) => entry.title)).toEqual(["Outage"]);
    expect(open[0]!.thread!.earlierCount).toBe(2);
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual(["Deploy OK", "Outage"]);

    // A run after all of them replaces it as usual.
    const fourth = await run(owner, task.id, "fourth");
    await note(owner, fourth.chat.id, fourth.turnId, { key: "r", title: "Recovered" });
    expect((await openNotes(owner)).map((entry) => entry.title)).toEqual(["Recovered"]);
  });

  test("a run's own follow-up after its late time-sensitive note stays open and alerts", async () => {
    if (!client) return;
    const owner = await person("late-follow-up");
    const task = await schedule(owner, "new_session_per_run");
    const slow = await run(owner, task.id, "slow");
    const middle = await run(owner, task.id, "middle");
    const fast = await run(owner, task.id, "fast");
    await note(owner, fast.chat.id, fast.turnId, { key: "r", title: "All clear" });
    await note(owner, slow.chat.id, slow.turnId, {
      key: "r",
      title: "Outage",
      urgency: "time_sensitive",
    });
    await note(owner, slow.chat.id, slow.turnId, { key: "r2", title: "Outage resolved" });
    // The middle run still reports late, behind the slow run's notes.
    await note(owner, middle.chat.id, middle.turnId, { key: "r", title: "Deploy OK, slow" });
    expect((await openNotes(owner)).map((entry) => entry.title).sort()).toEqual([
      "Outage",
      "Outage resolved",
    ]);
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual([
      "All clear",
      "Outage",
      "Outage resolved",
    ]);
  });

  test("a late note doesn't replace a newer run's note from before threads began", async () => {
    if (!client) return;
    const owner = await person("late-legacy");
    const task = await schedule(owner, "new_session_per_run");
    const older = await run(owner, task.id, "older");
    const newer = await run(owner, task.id, "newer");
    await note(owner, newer.chat.id, newer.turnId, { key: "r", title: "Deploy OK" });
    const [legacy] = await openNotes(owner);
    // The newer run posted before 1957 was live: no thread or run time recorded.
    await owned!.admin`
      update opengeni_private.inbox_items
      set thread_key = null, posted_turn_id = null, thread_aware = null,
        thread_run_at = null, thread_run_id = null
      where id = ${legacy!.id}`;
    await note(owner, older.chat.id, older.turnId, { key: "r", title: "Deploy failed" });
    const open = await openNotes(owner);
    expect(open.map((entry) => entry.title)).toEqual(["Deploy OK"]);
    expect(open[0]!.thread!.earlierCount).toBe(1);
    expect(open[0]!.thread!.earlier.map((earlier) => earlier.title)).toEqual(["Deploy failed"]);
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual(["Deploy OK"]);
  });

  test("an event-triggered run's notes stay separate alerts", async () => {
    if (!client) return;
    const owner = await person("events");
    const task = await schedule(owner, "new_session_per_run");
    for (const number of [101, 102]) {
      const pr = await run(owner, task.id, `pr ${number}`, "event");
      await note(owner, pr.chat.id, pr.turnId, { key: "pr", title: `New PR #${number}` });
    }
    const open = await openNotes(owner);
    expect(open.map((entry) => entry.title).sort()).toEqual(["New PR #101", "New PR #102"]);
    expect(open.every((entry) => entry.thread === null)).toBe(true);
    const pushes = await agentPushes(owner);
    expect(pushes.map((push) => push.title)).toEqual(["New PR #101", "New PR #102"]);
    expect(pushes.some((push) => "collapseKey" in push)).toBe(false);
  });

  test("an older run's push retried late never replaces the newer run's alert on the phone", async () => {
    if (!client) return;
    const owner = await person("push-retry");
    const task = await schedule(owner, "new_session_per_run");
    const first = await run(owner, task.id, "a");
    await note(owner, first.chat.id, first.turnId, { key: "r", title: "Deploys OK" });
    // A's push fails for now and waits to be retried.
    const a = await claimDue(owner);
    expect(a.mine.map((push) => push.title)).toEqual(["Deploys OK"]);
    await settle(a.claimId, a.mine[0]!.id, "retry");
    // B changes the result and its push is delivered first.
    const second = await run(owner, task.id, "b");
    await note(owner, second.chat.id, second.turnId, { key: "r", title: "Deploy failed: api" });
    const b = await claimDue(owner);
    expect(b.mine.map((push) => push.title)).toEqual(["Deploy failed: api"]);
    await settle(b.claimId, b.mine[0]!.id, "delivered");
    // A's retry comes due: it is dropped, not sent over B.
    await owned!.admin`
      update opengeni_private.native_push_deliveries set next_attempt_at = now() - interval '1 second'
      where id = ${a.mine[0]!.id}`;
    expect((await claimDue(owner)).mine).toEqual([]);
    const [dropped] = await owned!.admin<
      Array<{ delivered: boolean; failed: boolean; last_error: string | null }>
    >`select delivered_at is not null as delivered, failed_at is not null as failed, last_error
      from opengeni_private.native_push_deliveries where id = ${a.mine[0]!.id}`;
    expect(dropped).toEqual({ delivered: false, failed: true, last_error: "superseded" });
    // Two changes queued before either is sent: only the newer one goes out.
    for (const [label, title] of [
      ["c", "Deploy fixed"],
      ["d", "Deploy failed: web"],
    ] as const) {
      const next = await run(owner, task.id, label);
      await note(owner, next.chat.id, next.turnId, { key: "r", title });
    }
    const d = await claimDue(owner);
    expect(d.mine.map((push) => push.title)).toEqual(["Deploy failed: web"]);
    await settle(d.claimId, d.mine[0]!.id, "delivered");
    // A retry waiting while the newer push fails for good stays dropped: the
    // inbox shows the newer note.
    const e = await run(owner, task.id, "e");
    await note(owner, e.chat.id, e.turnId, { key: "r", title: "Deploys OK again" });
    const retried = await claimDue(owner);
    expect(retried.mine.map((push) => push.title)).toEqual(["Deploys OK again"]);
    await settle(retried.claimId, retried.mine[0]!.id, "retry");
    const f = await run(owner, task.id, "f");
    await note(owner, f.chat.id, f.turnId, { key: "r", title: "Deploy failed: db" });
    const failing = await claimDue(owner);
    expect(failing.mine.map((push) => push.title)).toEqual(["Deploy failed: db"]);
    await owned!.admin`select opengeni_private.settle_native_push_delivery_v1(
      ${failing.claimId}::uuid, ${failing.mine[0]!.id}::uuid, 'failed', '400 bad request', 30)`;
    await owned!.admin`
      update opengeni_private.native_push_deliveries set next_attempt_at = now() - interval '1 second'
      where id = ${retried.mine[0]!.id}`;
    expect((await claimDue(owner)).mine).toEqual([]);
  });

  test("a thread's push queued later is newer, whatever its transaction start or the clock says", async () => {
    if (!client) return;
    const owner = await person("push-order");
    const task = await schedule(owner, "new_session_per_run");
    const first = await run(owner, task.id, "a");
    await note(owner, first.chat.id, first.turnId, { key: "r", title: "Deploys OK" });
    const second = await run(owner, task.id, "b");
    await note(owner, second.chat.id, second.turnId, { key: "r", title: "Deploy failed: api" });
    // B's transaction began before A's (it waited on a lock), or the clock
    // went back: its row's `created_at` is the earlier one. The order it was
    // queued in, from a sequence, still wins.
    await owned!.admin`
      update opengeni_private.native_push_deliveries
      set created_at = created_at - interval '1 minute'
      where auth_session_id = ${owner.authSessionId} and payload->>'title' = 'Deploy failed: api'`;
    const orders = await owned!.admin<Array<{ title: string; order: string }>>`
      select payload->>'title' as title, payload->>'threadOrder' as order
      from opengeni_private.native_push_deliveries
      where auth_session_id = ${owner.authSessionId} order by (payload->>'threadOrder')::bigint`;
    expect(orders.map((row) => row.title)).toEqual(["Deploys OK", "Deploy failed: api"]);
    expect(orders.every((row) => /^[1-9][0-9]*$/.test(row.order))).toBe(true);
    expect((await claimDue(owner)).mine.map((push) => push.title)).toEqual(["Deploy failed: api"]);
  });

  test("a thread's push waits while another is being sent to the same phone", async () => {
    if (!client) return;
    const owner = await person("push-in-flight");
    const task = await schedule(owner, "new_session_per_run");
    const thread = `schedule:${task.id}`;
    const due = () => owned!.admin`
      update opengeni_private.native_push_deliveries set next_attempt_at = now() - interval '1 second'
      where auth_session_id = ${owner.authSessionId} and delivered_at is null and failed_at is null`;
    const first = await run(owner, task.id, "a");
    await note(owner, first.chat.id, first.turnId, { key: "r", title: "Deploys OK" });
    // One replica claims A and is still sending it.
    const a = await claimDue(owner);
    expect(a.mine.map((push) => push.title)).toEqual(["Deploys OK"]);
    const second = await run(owner, task.id, "b");
    await note(owner, second.chat.id, second.turnId, { key: "r", title: "Deploy failed: api" });
    // Another replica leaves B until A's send settles, and wakes the pumps
    // for when B is due again.
    const wakes: string[] = [];
    const listener = postgres(owned!.adminUrl, { max: 1 });
    try {
      await listener.listen("opengeni_queue_wakes", (payload) => wakes.push(payload));
      expect((await claimDue(owner)).mine).toEqual([]);
      for (let attempt = 0; attempt < 40 && wakes.length === 0; attempt += 1) await Bun.sleep(25);
    } finally {
      await listener.end();
    }
    expect(wakes.map((wake) => JSON.parse(wake))).toContainEqual({
      queue: "native_push",
      in: 1000,
    });
    // A send whose lease ran out (the dispatcher has given up on it) holds nothing.
    await owned!.admin`
      update opengeni_private.native_push_deliveries set claimed_until = now() - interval '1 second'
      where id = ${a.mine[0]!.id}`;
    await due();
    const afterLease = await claimDue(owner);
    expect(afterLease.mine.map((push) => push.title)).toEqual(["Deploy failed: api"]);
    await owned!.admin`
      update opengeni_private.native_push_deliveries
      set claimed_until = now() + interval '1 minute', claim_id = ${a.claimId}
      where id = ${a.mine[0]!.id}`;
    await owned!.admin`
      update opengeni_private.native_push_deliveries
      set claimed_until = null, claim_id = null, next_attempt_at = now() - interval '1 second'
      where id = ${afterLease.mine[0]!.id}`;
    // A fails for now: B goes, and A's retry is then dropped.
    await settle(a.claimId, a.mine[0]!.id, "retry");
    await due();
    expect((await claimDue(owner)).mine.map((push) => push.title)).toEqual(["Deploy failed: api"]);
    // A claimer deciding this thread's pushes to the phone holds them from others.
    const third = await run(owner, task.id, "c");
    await note(owner, third.chat.id, third.turnId, { key: "r", title: "Deploy fixed" });
    await owned!.admin`
      update opengeni_private.native_push_deliveries set claimed_until = null, claim_id = null,
        delivered_at = now()
      where auth_session_id = ${owner.authSessionId} and payload->>'title' = 'Deploy failed: api'`;
    const deciding = await owned!.admin.reserve();
    try {
      await deciding`begin`;
      await deciding`select pg_advisory_xact_lock(hashtextextended(${`native-push-thread:${owner.authSessionId}:${thread}`}, 0))`;
      expect((await claimDue(owner)).mine).toEqual([]);
      await deciding`rollback`;
    } finally {
      deciding.release();
    }
    await due();
    expect((await claimDue(owner)).mine.map((push) => push.title)).toEqual(["Deploy fixed"]);
  });

  test("a person's follow-up in yesterday's run chat leaves today's note alone", async () => {
    if (!client) return;
    const owner = await person("follow-up");
    const task = await schedule(owner, "new_session_per_run");
    const yesterday = await run(owner, task.id, "yesterday");
    await note(owner, yesterday.chat.id, yesterday.turnId, { key: "r", title: "Yesterday" });
    const today = await run(owner, task.id, "today");
    await note(owner, today.chat.id, today.turnId, { key: "r", title: "Today" });
    await note(owner, yesterday.chat.id, await turn(owner, yesterday.chat.id, null), {
      key: "answer",
      title: "Answer to your question",
    });
    const open = await openNotes(owner);
    expect(open.map((entry) => entry.title).sort()).toEqual(["Answer to your question", "Today"]);
    expect(open.find((entry) => entry.title === "Answer to your question")!.thread).toBeNull();
  });

  test("a repeat keeps the snooze of the note it repeats; a change or a time-sensitive note breaks through", async () => {
    if (!client) return;
    const owner = await person("snooze");
    const task = await schedule(owner, "new_session_per_run");
    const snooze = async () => {
      const [open] = await openNotes(owner);
      const [row] = await owned!.admin<Array<{ until: Date }>>`
        update opengeni_private.inbox_items set snoozed_until = now() + interval '1 day'
        where id = ${open!.id} returning snoozed_until as until`;
      return row!.until;
    };
    const post = async (label: string, title: string, urgency?: "time_sensitive") => {
      const posted = await run(owner, task.id, label);
      await note(owner, posted.chat.id, posted.turnId, {
        key: "r",
        title,
        ...(urgency ? { urgency } : {}),
      });
      const open = await openNotes(owner);
      expect(open).toHaveLength(1);
      return open[0]!;
    };

    await post("first", "Report");
    const until = await snooze();
    const repeat = await post("second", "Report");
    expect(Date.parse(repeat.snoozedUntil!)).toBe(until.getTime());

    const changed = await post("third", "Report: failed");
    expect(changed.snoozedUntil).toBeNull();

    await snooze();
    const urgent = await post("fourth", "Report: failed", "time_sensitive");
    expect(urgent.snoozedUntil).toBeNull();
    expect(urgent.thread!.earlierCount).toBe(3);
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual([
      "Report",
      "Report: failed",
      "Report: failed",
    ]);
  });

  test("a repeat alerts again once the last one was read, or when it is time-sensitive", async () => {
    if (!client) return;
    const owner = await person("repeat");
    const task = await schedule(owner, "new_session_per_run");
    const post = async (label: string, urgency?: "time_sensitive") => {
      const next = await run(owner, task.id, label);
      await note(owner, next.chat.id, next.turnId, {
        key: "r",
        title: "API down",
        ...(urgency ? { urgency } : {}),
      });
      return (await openNotes(owner))[0]!;
    };
    const first = await post("09:00");
    await owned!.admin`
      update opengeni_private.inbox_items set seen_version = content_version
      where id = ${first.id}`;
    await post("10:00"); // the last one was read: alert
    await post("11:00"); // repeats an unread one: silent
    const last = await post("12:00", "time_sensitive"); // time-sensitive: alert
    expect(last.thread!.earlierCount).toBe(3);
    expect((await agentPushes(owner)).length).toBe(3);
  });

  test("a note that repeats only one of a run's notes still alerts", async () => {
    if (!client) return;
    const owner = await person("repeat-one-of-two");
    const task = await schedule(owner, "new_session_per_run");
    const first = await run(owner, task.id, "a");
    await note(owner, first.chat.id, first.turnId, { key: "ok", title: "Deploys OK" });
    await note(owner, first.chat.id, first.turnId, { key: "failed", title: "Deploy failed: api" });
    // The phone shows the failure, the last alert. The next run's recovery
    // matches only the first note, so it alerts to replace the failure.
    const second = await run(owner, task.id, "b");
    await note(owner, second.chat.id, second.turnId, { key: "ok", title: "Deploys OK" });
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual([
      "Deploys OK",
      "Deploy failed: api",
      "Deploys OK",
    ]);
    // Notes left with an alert are found through their own small index,
    // however many notes the thread's chats hold.
    const plan = await owned!.admin.begin(async (tx) => {
      await tx`set local enable_seqscan = off`;
      return await tx<Array<{ "QUERY PLAN": string }>>`
        explain select 1 from opengeni_private.inbox_items stranded
        where stranded.account_id = ${owner.scope.accountId}
          and stranded.recipient_subject_id = ${owner.subjectId}
          and stranded.thread_key = ${`schedule:${task.id}`}
          and stranded.thread_key is not null
          and stranded.superseded_by_item_id is null
          and stranded.status <> 'open'
          and stranded.thread_alerted_version is not null`;
    });
    expect(plan.map((row) => row["QUERY PLAN"]).join("\n")).toContain(
      "inbox_items_thread_stranded_idx",
    );
  });

  test("a note that repeats an update its run made in place still alerts", async () => {
    if (!client) return;
    const owner = await person("repeat-after-update");
    const task = await schedule(owner, "new_session_per_run");
    const first = await run(owner, task.id, "a");
    await note(owner, first.chat.id, first.turnId, { key: "deploy", title: "Deploy failed" });
    // The run updates its note in place: no alert, so the phone still shows the failure.
    await note(owner, first.chat.id, first.turnId, { key: "deploy", title: "Deploy recovered" });
    // The next run says the same as the updated note, but alerts to replace the failure.
    const second = await run(owner, task.id, "b");
    await note(owner, second.chat.id, second.turnId, { key: "deploy", title: "Deploy recovered" });
    // Repeats of that alert, and of a silent repeat, stay silent.
    for (const label of ["c", "d"]) {
      const next = await run(owner, task.id, label);
      await note(owner, next.chat.id, next.turnId, { key: "deploy", title: "Deploy recovered" });
    }
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual([
      "Deploy failed",
      "Deploy recovered",
    ]);
  });

  test("a note its run posted again unchanged still counts as a repeat", async () => {
    if (!client) return;
    const owner = await person("repost-unchanged");
    const task = await schedule(owner, "new_session_per_run");
    const first = await run(owner, task.id, "a");
    await note(owner, first.chat.id, first.turnId, { key: "status", title: "Deploys OK" });
    // The run sends the same note again: the phone still shows exactly that.
    await note(owner, first.chat.id, first.turnId, { key: "status", title: "Deploys OK" });
    const second = await run(owner, task.id, "b");
    await note(owner, second.chat.id, second.turnId, { key: "status", title: "Deploys OK" });
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual(["Deploys OK"]);
  });

  test("a note read and then posted again unchanged alerts on the next run", async () => {
    if (!client) return;
    const owner = await person("repost-after-read");
    const task = await schedule(owner, "new_session_per_run");
    const first = await run(owner, task.id, "a");
    await note(owner, first.chat.id, first.turnId, { key: "status", title: "Deploys OK" });
    const sent = (await openNotes(owner))[0]!;
    // The person reads it, so its alert leaves the phone; the run then sends
    // it again unchanged, which makes it unread without an alert.
    await owned!.admin`
      update opengeni_private.inbox_items set seen_version = content_version
      where id = ${sent.id}`;
    await note(owner, first.chat.id, first.turnId, { key: "status", title: "Deploys OK" });
    const second = await run(owner, task.id, "b");
    await note(owner, second.chat.id, second.turnId, { key: "status", title: "Deploys OK" });
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual([
      "Deploys OK",
      "Deploys OK",
    ]);
  });

  test("withdrawing a note whose alert a later one replaced keeps the repeat silent", async () => {
    if (!client) return;
    const owner = await person("withdrawn-earlier");
    const task = await schedule(owner, "new_session_per_run");
    const first = await run(owner, task.id, "a");
    await note(owner, first.chat.id, first.turnId, { key: "failed", title: "Deploy failed: api" });
    await note(owner, first.chat.id, first.turnId, { key: "ok", title: "Deploys OK" });
    // The recovery's alert already replaced the failure's on the phone.
    await appendSessionEvents(db(), owner.scope.workspaceId, first.chat.id, [
      {
        type: "session.notification.withdrawn",
        payload: { key: "failed" },
        turnId: first.turnId,
      },
    ]);
    const second = await run(owner, task.id, "b");
    await note(owner, second.chat.id, second.turnId, { key: "ok", title: "Deploys OK" });
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual([
      "Deploy failed: api",
      "Deploys OK",
    ]);
  });

  test("a repeat alerts when the run's latest alert was withdrawn", async () => {
    if (!client) return;
    const owner = await person("withdrawn-latest");
    const task = await schedule(owner, "new_session_per_run");
    const first = await run(owner, task.id, "a");
    await note(owner, first.chat.id, first.turnId, { key: "ok", title: "Deploys OK" });
    await note(owner, first.chat.id, first.turnId, { key: "failed", title: "Deploy failed: api" });
    // The run takes the failure back; the phone still shows its alert.
    await appendSessionEvents(db(), owner.scope.workspaceId, first.chat.id, [
      {
        type: "session.notification.withdrawn",
        payload: { key: "failed" },
        turnId: first.turnId,
      },
    ]);
    // The next run repeats the open note, and alerts to replace the failure.
    const second = await run(owner, task.id, "b");
    await note(owner, second.chat.id, second.turnId, { key: "ok", title: "Deploys OK" });
    // That alert replaced the failure on the phone: a repeat of it is silent.
    const third = await run(owner, task.id, "c");
    await note(owner, third.chat.id, third.turnId, { key: "ok", title: "Deploys OK" });
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual([
      "Deploys OK",
      "Deploy failed: api",
      "Deploys OK",
    ]);
  });

  test("runs posting at the same time still leave one open note", async () => {
    if (!client) return;
    const owner = await person("concurrent");
    const task = await schedule(owner, "new_session_per_run");
    const runs = await Promise.all(
      Array.from({ length: 6 }, async (_, index) => {
        const runChat = await chat(owner, `concurrent ${index}`);
        return { runChat, turnId: await turn(owner, runChat.id, task.id), index };
      }),
    );
    await Promise.all(
      runs.map(({ runChat, turnId, index }) =>
        note(owner, runChat.id, turnId, { key: `k-${index}`, title: `Run ${index}` }),
      ),
    );
    const open = await openNotes(owner);
    expect(open).toHaveLength(1);
    expect(open[0]!.thread!.earlierCount).toBe(5);
  });

  test("a run updating its note while the next run replaces it keeps the update", async () => {
    if (!client) return;
    const owner = await person("lock-order");
    const task = await schedule(owner, "new_session_per_run");
    const runChat = await chat(owner, "lock-order");
    const runTurn = await turn(owner, runChat.id, task.id);
    await note(owner, runChat.id, runTurn, { key: "k", title: "Checking" });
    const [current] = await openNotes(owner);
    // The next run holds the thread and is about to replace this note.
    const next = await owned!.admin.reserve();
    try {
      await next`begin`;
      await next`select pg_advisory_xact_lock(hashtextextended(${`inbox-thread:${owner.scope.accountId}:${owner.subjectId}:schedule:${task.id}`}, 0))`;
      // Meanwhile this run updates its own note in place.
      const update = note(owner, runChat.id, runTurn, { key: "k", title: "Checked: all good" });
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const [waiting] = await owned!.admin<Array<{ count: number }>>`
          select count(*)::int as count from pg_locks
          where locktype = 'advisory' and not granted`;
        if (waiting!.count > 0) break;
        await Bun.sleep(25);
      }
      await next`
        update opengeni_private.inbox_items set status = 'resolved', resolved_at = now()
        where id = ${current!.id}`;
      await next`rollback`;
      await update;
    } finally {
      next.release();
    }
    // Neither waited on the other: the run's update was not lost to a deadlock.
    const [after] = await openNotes(owner);
    expect(after!.id).toBe(current!.id);
    expect(after!.title).toBe("Checked: all good");
  });

  test("a run withdrawing a note while the next run replaces it loses neither", async () => {
    if (!client) return;
    const owner = await person("withdraw-order");
    const task = await schedule(owner, "new_session_per_run");
    const first = await run(owner, task.id, "a");
    await note(owner, first.chat.id, first.turnId, { key: "ok", title: "Deploys OK" });
    await note(owner, first.chat.id, first.turnId, { key: "failed", title: "Deploy failed" });
    const second = await run(owner, task.id, "b");
    const waiting = async (count: number) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const [row] = await owned!.admin<Array<{ count: number }>>`
          select count(*)::int as count from pg_locks where not granted`;
        if (row!.count >= count) return;
        await Bun.sleep(25);
      }
    };
    // A row with the next run's key, not yet committed: its note takes the
    // thread lock, then waits on this row.
    const barrier = await owned!.admin.reserve();
    try {
      await barrier`begin`;
      await barrier`
        insert into opengeni_private.inbox_items
          (account_id, workspace_id, session_id, recipient_subject_id, kind, source_key, title)
        values (${owner.scope.accountId}, ${owner.scope.workspaceId}, ${second.chat.id},
          ${owner.subjectId}, 'notification', 'ok', 'barrier')`;
      const next = note(owner, second.chat.id, second.turnId, { key: "ok", title: "Deploys OK" });
      await waiting(1);
      // Meanwhile the first run withdraws its failure and posts again.
      const earlier = appendSessionEvents(db(), owner.scope.workspaceId, first.chat.id, [
        {
          type: "session.notification.withdrawn",
          payload: { key: "failed" },
          turnId: first.turnId,
        },
        {
          type: "session.notification.posted",
          payload: { key: "late", title: "Also checked", body: "" },
          turnId: first.turnId,
        },
      ]);
      await waiting(2);
      await barrier`rollback`;
      await Promise.all([next, earlier]);
    } finally {
      barrier.release();
    }
    // Neither note was lost to a deadlock: the next run's is current, and
    // the first run's late one is listed under it.
    const [current] = await openNotes(owner);
    expect(current!.title).toBe("Deploys OK");
    expect(current!.sessionId).toBe(second.chat.id);
    const [late] = await owned!.admin<Array<{ status: string; superseded_by_item_id: string }>>`
      select status, superseded_by_item_id from opengeni_private.inbox_items
      where session_id = ${first.chat.id} and source_key = 'late'`;
    expect(late).toEqual({ status: "resolved", superseded_by_item_id: current!.id });
  });

  test("an older run's note posted while a newer run withdraws its note from before threads stays open", async () => {
    if (!client) return;
    const owner = await person("withdraw-legacy");
    const task = await schedule(owner, "new_session_per_run");
    const older = await run(owner, task.id, "older");
    const newer = await run(owner, task.id, "newer");
    await note(owner, newer.chat.id, newer.turnId, { key: "r", title: "Deploy OK" });
    const [legacy] = await openNotes(owner);
    // The newer run posted before 1957 was live: no thread or run time recorded.
    await owned!.admin`
      update opengeni_private.inbox_items
      set thread_key = null, posted_turn_id = null, thread_aware = null,
        thread_run_at = null, thread_run_id = null
      where id = ${legacy!.id}`;
    const waiting = async (count: number) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const [row] = await owned!.admin<Array<{ count: number }>>`
          select count(*)::int as count from pg_locks where not granted`;
        if (row!.count >= count) return;
        await Bun.sleep(25);
      }
    };
    // The newer run withdraws its note; its transaction stays open on a
    // row with the key of the turnless notice it posts next.
    const barrier = await owned!.admin.reserve();
    try {
      await barrier`begin`;
      await barrier`
        insert into opengeni_private.inbox_items
          (account_id, workspace_id, session_id, recipient_subject_id, kind, source_key, title)
        values (${owner.scope.accountId}, ${owner.scope.workspaceId}, ${newer.chat.id},
          ${owner.subjectId}, 'notification', 'hold', 'barrier')`;
      const withdrawal = appendSessionEvents(db(), owner.scope.workspaceId, newer.chat.id, [
        { type: "session.notification.withdrawn", payload: { key: "r" }, turnId: newer.turnId },
        {
          type: "session.notification.posted",
          payload: { key: "hold", title: "Hold", body: "" },
          turnId: null,
        },
      ]);
      await waiting(1);
      // Meanwhile the older run reports late.
      const late = note(owner, older.chat.id, older.turnId, { key: "r", title: "Deploy failed" });
      await waiting(2);
      await barrier`rollback`;
      await Promise.all([withdrawal, late]);
    } finally {
      barrier.release();
    }
    // The newer note was withdrawn before the older one was filed, so the
    // older one isn't hidden under it.
    expect((await openNotes(owner)).map((open) => open.title).sort()).toEqual([
      "Deploy failed",
      "Hold",
    ]);
  });

  test("an older run's note posted while the person dismisses the newer run's note stays open and alerts", async () => {
    if (!client) return;
    const owner = await person("dismiss-late");
    const task = await schedule(owner, "new_session_per_run");
    const older = await run(owner, task.id, "older");
    const newer = await run(owner, task.id, "newer");
    await note(owner, newer.chat.id, newer.turnId, { key: "r", title: "Deploy OK" });
    const [current] = await openNotes(owner);
    const waiting = async (count: number) => {
      for (let attempt = 0; attempt < 200; attempt += 1) {
        const [row] = await owned!.admin<Array<{ count: number }>>`
          select count(*)::int as count from pg_locks where not granted`;
        if (row!.count >= count) return;
        await Bun.sleep(25);
      }
    };
    // The person dismisses the newer note; its transaction is still open
    // when the older run reports late.
    const dismissal = await owned!.admin.reserve();
    try {
      await dismissal`begin`;
      await dismissal`
        select opengeni_private.update_inbox_item_attention_v1(${current!.id}::uuid,
          ${owner.scope.accountId}::uuid, ${owner.subjectId}, false, false, null, true)`;
      const late = note(owner, older.chat.id, older.turnId, { key: "r", title: "Deploy failed" });
      await waiting(1);
      await dismissal`commit`;
      await late;
    } finally {
      dismissal.release();
    }
    // The newer note left the inbox, so the older one isn't hidden under it.
    expect((await openNotes(owner)).map((open) => open.title)).toEqual(["Deploy failed"]);
    expect((await agentPushes(owner)).map((push) => push.title)).toEqual([
      "Deploy OK",
      "Deploy failed",
    ]);
  });

  test("every change to a person's inbox hints only them, with no content", async () => {
    if (!client) return;
    const owner = await person("hint");
    const listener = postgres(owned!.adminUrl, { max: 1 });
    const hints: Array<Record<string, unknown>> = [];
    try {
      await listener.listen("opengeni_session_lists", (payload) => {
        const value = JSON.parse(payload) as Record<string, unknown>;
        if (value.inbox === true) hints.push(value);
      });
      const own = await chat(owner, "hinted");
      await note(owner, own.id, await turn(owner, own.id, null), {
        key: "h",
        title: "Secret title",
      });
      const deadline = Date.now() + 5_000;
      while (!hints.length && Date.now() < deadline) await Bun.sleep(25);
      expect(hints[0]).toEqual({
        schema: expect.any(String),
        workspaceId: owner.scope.workspaceId,
        sessionId: null,
        subjectId: owner.subjectId,
        all: false,
        inbox: true,
      });
      expect(JSON.stringify(hints)).not.toContain("Secret title");
    } finally {
      await listener.end();
    }
  });
});

// 2144: posting under a dismissed item's key. New content opens it again and
// alerts; an unchanged repeat stays dismissed.
describe("an inbox item posted again after the person dismissed it", () => {
  const dismiss = async (owner: Person) => {
    for (const item of await listInboxEntries(db(), {
      accountId: owner.scope.accountId,
      subjectId: owner.subjectId,
    })) {
      await updateInboxItemAttention(db(), {
        itemId: item.id,
        accountId: owner.scope.accountId,
        subjectId: owner.subjectId,
        dismissed: true,
      });
    }
  };
  const openItems = async (owner: Person) =>
    await listInboxEntries(db(), {
      accountId: owner.scope.accountId,
      subjectId: owner.subjectId,
    });

  test("a notification opens again on new content only, whichever part of it is new", async () => {
    if (!client) return;
    const owner = await person("again");
    const { id } = await chat(owner, "again");
    const base = { key: "build", title: "Build", body: "Started" };
    const post = async (payload: Record<string, unknown>) => {
      await appendSessionEvents(db(), owner.scope.workspaceId, id, [
        { type: "session.notification.posted", payload: { ...base, ...payload } },
      ]);
      return { open: (await openItems(owner)).length, alerts: (await agentPushes(owner)).length };
    };
    expect(await post({})).toEqual({ open: 1, alerts: 1 });
    // Still open: a change updates it in place without an alert.
    expect(await post({ body: "Halfway" })).toEqual({ open: 1, alerts: 1 });
    await dismiss(owner);
    expect(await post({ body: "Halfway" })).toEqual({ open: 0, alerts: 1 });
    let alerts = 1;
    let content: Record<string, unknown> = { body: "Halfway" };
    for (const change of [
      { body: "Failed" },
      { title: "Build failed" },
      { subtitle: "Billing" },
      { facts: [{ label: "Tests", value: "3 failed" }] },
      { link: { url: "https://example.test/build", label: "Open build" } },
      { urgency: "time_sensitive" },
    ]) {
      content = { ...content, ...change };
      alerts += 1;
      expect(await post(content)).toEqual({ open: 1, alerts });
      const [item] = await openItems(owner);
      expect(item).toMatchObject({ ...change, unread: true, status: "open" });
      await dismiss(owner);
      expect(await post(content)).toEqual({ open: 0, alerts });
    }
    // Less urgent is nothing new to read.
    expect(await post({ ...content, urgency: "normal" })).toEqual({ open: 0, alerts });
  });

  test("a schedule's note filed at once under a newer run's says so, posted new or again", async () => {
    if (!client) return;
    const owner = await person("filed-late");
    const task = await schedule(owner, "new_session_per_run");
    const older = await run(owner, task.id, "older");
    const newer = await run(owner, task.id, "newer");
    const outcome = async (from: typeof older, title: string, urgency = "normal") =>
      await db().transaction(async (tx) => {
        const [event] = await appendSessionEvents(
          tx as never,
          owner.scope.workspaceId,
          from.chat.id,
          [
            {
              type: "session.notification.posted",
              payload: { key: "r", title, body: "", urgency },
              turnId: from.turnId,
            },
          ],
        );
        return await readInboxNoticeOutcome(tx as never, event!.id);
      });
    expect(await outcome(newer, "Deploy OK")).toBe("opened");
    expect(await outcome(older, "Deploy failed")).toBe("filed_late");
    expect(await outcome(older, "Deploy failed twice")).toBe("filed_late");
    expect((await openItems(owner)).map((item) => item.title)).toEqual(["Deploy OK"]);
    expect(await agentPushes(owner)).toHaveLength(1);
    expect(await outcome(older, "Outage", "time_sensitive")).toBe("opened");

    // A note outside the thread (posted by hand in the older run's chat after a
    // newer run) stays open beside the newer run's note, until the older run
    // itself updates it.
    const slow = await run(owner, task.id, "slow");
    const fast = await run(owner, task.id, "fast");
    expect(await outcome(fast, "All clear")).toBe("opened");
    await note(owner, slow.chat.id, null, { key: "r", title: "Still checking" });
    expect((await openItems(owner)).map((item) => item.title).sort()).toEqual([
      "All clear",
      "Still checking",
    ]);
    const alerts = (await agentPushes(owner)).length;
    expect(await outcome(slow, "Checked late")).toBe("filed_late");
    expect((await openItems(owner)).map((item) => item.title)).toEqual(["All clear"]);
    expect(await agentPushes(owner)).toHaveLength(alerts);
  });

  test("a dismissed capacity notice comes back for a new reason, not for another time", async () => {
    if (!client) return;
    const owner = await person("capacity");
    const { id } = await chat(owner, "capacity");
    const turnId = crypto.randomUUID();
    const post = async (waitReason: string, resetsAt: Date | null, label = "Team") => {
      await appendSessionEvents(db(), owner.scope.workspaceId, id, [
        {
          type: "session.notification.posted",
          payload: capacityWaitNotificationPayload({
            turnId,
            provider: "codex",
            resetsAt,
            waitReason,
            waitAccount: { label, personal: false } as never,
          }),
        },
      ]);
      return { open: (await openItems(owner)).length, alerts: (await agentPushes(owner)).length };
    };
    const hours = (count: number) => new Date(Date.now() + count * 3_600_000);
    expect(await post("no_eligible_capacity", hours(1))).toEqual({ open: 1, alerts: 1 });
    expect(await post("no_eligible_capacity", hours(2))).toEqual({ open: 1, alerts: 1 });
    await dismiss(owner);
    // Another reset, none, and one again: the same wait.
    for (const reset of [hours(3), null, hours(4)])
      expect(await post("no_eligible_capacity", reset)).toEqual({ open: 0, alerts: 1 });
    expect(await post("pinned_account_unavailable", hours(4))).toEqual({ open: 1, alerts: 2 });
    await dismiss(owner);
    expect(await post("pinned_account_unavailable", hours(5))).toEqual({ open: 0, alerts: 2 });
    // The account it waits for is part of the reason.
    expect(await post("pinned_account_unavailable", hours(5), "Spare")).toEqual({
      open: 1,
      alerts: 3,
    });
  });

  test("an item that opens again drops the snooze it was dismissed with", async () => {
    if (!client) return;
    const owner = await person("snoozed");
    const { id } = await chat(owner, "snoozed");
    await note(owner, id, null, { key: "k", title: "Started" });
    const [item] = await openItems(owner);
    await updateInboxItemAttention(db(), {
      itemId: item!.id,
      accountId: owner.scope.accountId,
      subjectId: owner.subjectId,
      snoozedUntil: new Date(Date.now() + 3_600_000).toISOString(),
      dismissed: true,
    });
    await note(owner, id, null, { key: "k", title: "Failed" });
    expect(await openItems(owner)).toMatchObject([{ title: "Failed", snoozedUntil: null }]);
  });

  test("a finished turn's reply opens a dismissed reply again, even in the same words", async () => {
    if (!client) return;
    const owner = await person("same-reply");
    await owned!.admin`
      insert into opengeni_private.inbox_settings (account_id, subject_id, replies)
      values (${owner.scope.accountId}, ${owner.subjectId}, true)
      on conflict (account_id, subject_id) do update set replies = true`;
    const { id } = await chat(owner, "same-reply");
    const answer = async () => {
      const turnId = await turn(owner, id, null);
      await appendSessionEvents(db(), owner.scope.workspaceId, id, [
        { type: "agent.message.completed", payload: { text: "Done." }, turnId },
        { type: "turn.completed", payload: { output: "Done." }, turnId },
      ]);
    };
    await answer();
    expect(await openItems(owner)).toMatchObject([{ kind: "reply", title: "Done." }]);
    await dismiss(owner);
    expect(await openItems(owner)).toEqual([]);
    await answer();
    expect(await openItems(owner)).toMatchObject([{ kind: "reply", title: "Done.", unread: true }]);
  });

  test("a reply is new even in the same words; a paused goal and a question follow the rule", async () => {
    if (!client) return;
    const owner = await person("kinds");
    const { id } = await chat(owner, "kinds");
    const open = async (kind: string, key: string, title: string, details = {}) => {
      const [row] = await owned!.admin<Array<{ outcome: string }>>`
        select opengeni_private.open_inbox_item_v2(
          ${owner.scope.accountId}::uuid, ${owner.scope.workspaceId}::uuid, ${id}::uuid,
          ${owner.subjectId}, ${kind}, ${key}, ${title}, '', 'normal', '[]'::jsonb,
          ${owned!.admin.json(details)}::jsonb) as outcome`;
      return row!.outcome;
    };
    expect(await open("reply", "reply", "Done.", { replySequence: 5 })).toBe("opened");
    await owned!
      .admin`select opengeni_private.mark_inbox_item_event_v1(${id}, 'reply', 'reply', 5)`;
    await dismiss(owner);
    expect(await open("reply", "reply", "Done.", { replySequence: 5 })).toBe("still_dismissed");
    expect(await open("reply", "reply", "Done.", { replySequence: 9 })).toBe("opened");
    for (const kind of ["goal_paused", "question", "approval"]) {
      expect(await open(kind, "one", "Which way?")).toBe("opened");
      expect(await open(kind, "one", "Which way now?")).toBe("updated");
      await dismiss(owner);
      expect(await open(kind, "one", "Which way now?")).toBe("still_dismissed");
      expect(await open(kind, "one", "Left or right?")).toBe("opened");
    }
  });
});
