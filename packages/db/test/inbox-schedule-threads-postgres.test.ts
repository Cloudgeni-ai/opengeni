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
  registerNativePushDevice,
  type DbClient,
  type InboxItemRow,
} from "../src/index";
import type { ScheduledTaskRunMode } from "@opengeni/contracts";
import {
  ensureCanonicalHumanIdentityForAuthUser,
  getCanonicalHumanExactLoginBindingForAuthUser,
  getCanonicalHumanIdentityProjection,
  synchronizeCanonicalHumanLoginBindings,
} from "../src/canonical-human-identities";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// 1925: a schedule's repeated notes collapse to one current note per
// schedule, the replaced ones stay listed on it, a repeat alerts no phone,
// and every inbox change hints its recipient's open apps.

const MIGRATION = "1925_inbox_schedule_threads_and_live_counts.sql";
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
  await registerNativePushDevice(db(), {
    authSessionId,
    platform: "ios",
    appId: "ai.opengeni.app",
    environment: "development",
    token: "f".repeat(64),
    rules: ["needs_input", "reply_ready", "failed", "agent"],
  });
  return { scope, subjectId, authSessionId };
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
  options: { recordRunSession?: boolean } = {},
) {
  const turnId = crypto.randomUUID();
  const runId = taskId ? crypto.randomUUID() : null;
  await owned!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    if (taskId) {
      await tx`
        insert into scheduled_task_runs (id, task_id, trigger_type, status, account_id, workspace_id,
          session_id)
        values (${runId}, ${taskId}, 'scheduled', 'succeeded', ${owner.scope.accountId},
          ${owner.scope.workspaceId}, ${options.recordRunSession === false ? null : sessionId})`;
    }
    await tx`
      insert into session_turns (id, account_id, workspace_id, session_id,
        trigger_event_id, temporal_workflow_id, status, source, position, prompt, model,
        reasoning_effort, latency_mode, sandbox_backend, initiating_human_subject_id,
        scheduled_task_run_id, finished_at)
      values (${turnId}, ${owner.scope.accountId}, ${owner.scope.workspaceId}, ${sessionId},
        gen_random_uuid(), ${`thread-${turnId}`}, 'completed', ${taskId ? "schedule" : "user"},
        (select coalesce(max(position), 0) + 1 from session_turns where session_id = ${sessionId}),
        'go', 'scripted-model', 'medium', 'standard', 'none', ${owner.subjectId}, ${runId}, now())`;
  });
  return turnId;
}

async function note(
  owner: Person,
  sessionId: string,
  turnId: string | null,
  payload: { key: string; title: string; body?: string; recipientSubjectId?: string },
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

describe("1925 a schedule's notes collapse to one current note", () => {
  test("is a rolling migration that keeps signatures and adds the thread index concurrently", async () => {
    if (!client) return;
    const source = await Bun.file(new URL(`../drizzle/${MIGRATION}`, import.meta.url)).text();
    expect(source).toStartWith("-- deployment-mode: rolling");
    expect(source).not.toMatch(/\bDROP\s+(TABLE|COLUMN|FUNCTION|INDEX)\b/i);
    expect(source).not.toMatch(/CREATE\s+(UNIQUE\s+)?INDEX/i);
    const index = await Bun.file(
      new URL("../drizzle/1926_inbox_items_thread_idx.sql", import.meta.url),
    ).text();
    expect(index).toMatch(/CREATE INDEX CONCURRENTLY IF NOT EXISTS/);
  });

  test("each run's note replaces the last one, which stays listed on it; a repeat alerts no phone", async () => {
    if (!client) return;
    const owner = await person("daily");
    const task = await schedule(owner, "new_session_per_run");
    const ids: string[] = [];
    for (const [index, title] of ["Deploys OK", "Deploys OK", "Deploy failed: api"].entries()) {
      const run = await chat(owner, `run ${index}`);
      await note(owner, run.id, await turn(owner, run.id, task.id), {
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
  });

  test("one run's notes stay side by side, in its own chat as in a reused one", async () => {
    if (!client) return;
    const owner = await person("same-run");
    const perRun = await schedule(owner, "new_session_per_run");
    const run = await chat(owner, "per run");
    const first = await turn(owner, run.id, perRun.id);
    await note(owner, run.id, first, { key: "a", title: "First finding" });
    await note(owner, run.id, first, { key: "b", title: "Second finding" });
    // A later turn of the same run's chat (the person answered it) is the same run.
    await note(owner, run.id, await turn(owner, run.id, null), { key: "c", title: "Follow-up" });
    expect((await openNotes(owner)).map((open) => open.title).sort()).toEqual([
      "First finding",
      "Follow-up",
      "Second finding",
    ]);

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
      update opengeni_private.inbox_items set thread_key = null, posted_turn_id = null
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

  test("runs posting at the same time still leave one open note", async () => {
    if (!client) return;
    const owner = await person("concurrent");
    const task = await schedule(owner, "new_session_per_run");
    const runs = await Promise.all(
      Array.from({ length: 6 }, async (_, index) => {
        const run = await chat(owner, `concurrent ${index}`);
        return { run, turnId: await turn(owner, run.id, task.id), index };
      }),
    );
    await Promise.all(
      runs.map(({ run, turnId, index }) =>
        note(owner, run.id, turnId, { key: `k-${index}`, title: `Run ${index}` }),
      ),
    );
    const open = await openNotes(owner);
    expect(open).toHaveLength(1);
    expect(open[0]!.thread!.earlierCount).toBe(5);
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
