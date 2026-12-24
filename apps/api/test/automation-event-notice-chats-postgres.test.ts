import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { postTriggerNotices } from "@opengeni/core";
import {
  bootstrapWorkspace,
  createDb,
  createEventSource,
  createScheduledTask,
  createSession,
  deleteScheduledTask,
  recordEventDelivery,
  setScheduledTaskEvents,
  updateScheduledTask,
  type DbClient,
  type StoredEventInput,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { dispatchDueEventTriggers } from "../src/event-trigger-dispatch";

/* What an automation says about its event triggers names it. In a chat read by
   people who may not see it, that goes to its owner's inbox instead, once the
   runtime may call the routine of migration 2216. */

setDefaultTimeout(120_000);

const SYNC = "opengeni_private.sync_automation_event_inbox_notice_v1(uuid, text, text, text)";

let shared: SharedTestDatabase;
let client: DbClient;
let space: { accountId: string; workspaceId: string; subjectId: string };
const bus = new MemoryEventBus();

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("automation-event-notice-chats");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: randomUUID(),
    accountName: "Team",
    workspaceExternalSource: "test",
    workspaceExternalId: randomUUID(),
    workspaceName: "Team",
    subjectId: `user:${randomUUID()}`,
  });
  space = access.workspaceGrants[0]!;
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function mayTellInInbox(allowed: boolean) {
  await shared.admin.unsafe(
    allowed
      ? `grant execute on function ${SYNC} to opengeni_app`
      : `revoke execute on function ${SYNC} from opengeni_app`,
  );
}

/** A chat the workspace reads. */
async function chat(): Promise<string> {
  const session = await createSession(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    initialMessage: "Triage",
    resources: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: space.subjectId },
    subjectId: space.subjectId,
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  return session.id;
}

async function makeOnlyMe(sessionId: string) {
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set visibility = 'user_private', owner_subject_id = ${space.subjectId},
        owner_organization_membership_id = gen_random_uuid()
      where id = ${sessionId}`;
  });
}

/** An automation in `sessionId`, whose trigger hears everything from `kind`. */
async function automation(
  sessionId: string,
  visibility: "user_private" | "workspace_shared",
  kind: "webhook" | "workspace" = "webhook",
) {
  const task = await createScheduledTask(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    ownerSubjectId: space.subjectId,
    createdBy: { kind: "subject", subjectId: space.subjectId },
    name: "Watch the merger",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `schedule-${randomUUID()}`,
    runMode: "existing_session",
    targetSessionId: sessionId,
    overlapPolicy: "buffer_one",
    agentConfig: { prompt: "Triage", resources: [], tools: [], metadata: {} },
    metadata: {},
  } as Parameters<typeof createScheduledTask>[1]);
  await shared.admin`update scheduled_tasks set visibility = ${visibility} where id = ${task.id}`;
  const { source } = await createEventSource(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    createdBySubjectId: space.subjectId,
    kind,
    ...(kind === "webhook" ? { adapter: "standard", secretEncrypted: "encrypted-secret" } : {}),
    name: "Deploys",
    ownerSubjectId: space.subjectId,
    visibility: kind === "webhook" ? "workspace" : "private",
  } as Parameters<typeof createEventSource>[1]);
  await setScheduledTaskEvents(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    taskId: task.id,
    triggers: [{ sourceId: source.id, eventTypes: ["*"], conditions: [], includeOwnEvents: false }],
    maxRunsPerHour: 1,
  });
  return { taskId: task.id, sourceId: source.id };
}

async function deliver(sourceId: string, overrides: Partial<StoredEventInput> = {}) {
  const body = new TextEncoder().encode("{}");
  await recordEventDelivery(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    sourceId,
    status: "accepted",
    reason: null,
    dedupeKey: `webhook-id:${randomUUID()}`,
    body,
    bodyBytes: body.byteLength,
    bodySha256: createHash("sha256").update(body).digest("hex"),
    headers: {},
    events: [
      {
        externalId: null,
        streamKey: "",
        type: "deploy.failed",
        occurredAt: new Date(),
        subject: "deploy-1",
        summary: "It failed",
        url: null,
        actor: { kind: "person", name: "Ada" },
        data: {},
        dataTruncated: false,
        gapBefore: false,
        ...overrides,
      },
    ],
    match: () => true,
    settleMs: 0,
  });
}

async function dispatch() {
  const outcome = await dispatchDueEventTriggers({
    db: client.db,
    bus,
    settings: testSettings({ eventTriggersEnabled: true }),
    startRun: async () => undefined,
  });
  expect(outcome.failed).toBe(0);
}

function triggerNotice(taskId: string, sessionId: string | null, blocked: boolean) {
  return postTriggerNotices(
    { db: client.db, bus },
    space.workspaceId,
    [{ taskId, taskName: "Watch the merger", sessionId }],
    blocked ? { blocked: true, reason: "The app isn't answering" } : { blocked: false },
  );
}

/** The notices in a chat, as `posted <title>` or `withdrawn`. */
async function inChat(sessionId: string): Promise<string[]> {
  const rows = await shared.admin<{ type: string; title: string | null }[]>`
    select type, payload ->> 'title' as title from session_events
    where session_id = ${sessionId} and type like 'session.notification.%'
    order by sequence`;
  return rows.map((row) =>
    row.type === "session.notification.posted" ? `posted ${row.title}` : "withdrawn",
  );
}

async function inInbox(taskId: string) {
  return [
    ...(await shared.admin<
      {
        status: string;
        title: string;
        subtitle: string;
        body: string;
        recipient: string;
        key: string;
      }[]
    >`
      select status, title, subtitle, body, recipient_subject_id as recipient,
        source_key as key
      from opengeni_private.inbox_items
      where session_id is null and source_key like ${`automation-%${taskId}`}
      order by created_at`),
  ];
}

test("a trigger that stopped is told in the inbox when the chat may not name the automation", async () => {
  const room = await chat();
  const { taskId } = await automation(room, "user_private");

  // Until 2222 grants the routine the chat is told, as before: an owner who
  // isn't told is worse off.
  await mayTellInInbox(false);
  await triggerNotice(taskId, room, true);
  await triggerNotice(taskId, room, false);
  expect(await inChat(room)).toEqual(["posted Automation stopped receiving events", "withdrawn"]);
  expect(await inInbox(taskId)).toEqual([]);

  await mayTellInInbox(true);
  await triggerNotice(taskId, room, true);
  const notice = {
    status: "open",
    title: "Automation stopped receiving events",
    subtitle: "Watch the merger",
    recipient: space.subjectId,
  };
  expect(await inInbox(taskId)).toMatchObject([notice]);
  expect((await inInbox(taskId))[0]!.body).toStartWith("The app isn't answering.");
  const [item] = await shared.admin`select link from opengeni_private.inbox_items
    where session_id is null and source_key = ${`automation-trigger-${taskId}`}`;
  expect(item!.link).toEqual({
    url: `/workspaces/${space.workspaceId}/automations?taskId=${taskId}`,
    label: "Open automation",
  });
  // It works again, and stops once more: the same notice opens again.
  await triggerNotice(taskId, room, false);
  expect(await inInbox(taskId)).toMatchObject([{ ...notice, status: "resolved" }]);
  await triggerNotice(taskId, room, true);
  expect(await inInbox(taskId)).toMatchObject([notice]);
  // Told again about the same thing, a notice the owner dismissed stays so.
  await shared.admin`update opengeni_private.inbox_items set status = 'dismissed'
    where session_id is null and source_key = ${`automation-trigger-${taskId}`}`;
  await triggerNotice(taskId, room, true);
  expect(await inInbox(taskId)).toMatchObject([{ ...notice, status: "dismissed" }]);
  // The next outage is news again, though the notice says the same.
  await triggerNotice(taskId, room, false);
  expect(await inInbox(taskId)).toMatchObject([{ ...notice, status: "resolved" }]);
  await triggerNotice(taskId, room, true);
  expect(await inInbox(taskId)).toMatchObject([notice]);
  // None of it named the automation in the chat.
  expect((await inChat(room)).filter((entry) => entry !== "withdrawn")).toHaveLength(1);

  // Shared with the workspace, its chat is told again, and the inbox settles.
  await updateScheduledTask(client.db, space.workspaceId, taskId, {
    visibility: "workspace_shared",
  });
  await triggerNotice(taskId, room, true);
  expect((await inChat(room)).at(-1)).toBe("posted Automation stopped receiving events");
  expect(await inInbox(taskId)).toMatchObject([{ status: "resolved" }]);
});

test("its own Only me chat, or a shared automation's chat, still carries the notice", async () => {
  await mayTellInInbox(true);
  for (const visibility of ["user_private", "workspace_shared"] as const) {
    const room = await chat();
    const { taskId } = await automation(room, visibility);
    if (visibility === "user_private") await makeOnlyMe(room);
    await triggerNotice(taskId, room, true);
    expect(await inInbox(taskId)).toEqual([]);
    expect(await inChat(room)).toEqual(["posted Automation stopped receiving events"]);
  }
});

test("a shared automation hidden with its Only me chat isn't named in another chat", async () => {
  await mayTellInInbox(true);
  const room = await chat();
  const { taskId } = await automation(room, "workspace_shared");
  await makeOnlyMe(room);
  // The chat of an earlier run, read just before the automation moved.
  const earlier = await chat();
  await triggerNotice(taskId, earlier, true);
  expect(await inChat(earlier)).toEqual([]);
  expect(await inInbox(taskId)).toHaveLength(1);
});

test("held back, skipped and private events follow the same rule, before and after the grant", async () => {
  const cases = [
    {
      title: "Automation is holding events back",
      key: "throttle",
      kind: "webhook",
      send: async (sourceId: string) => {
        await deliver(sourceId);
        await dispatch();
        await deliver(sourceId);
        await dispatch();
      },
    },
    {
      title: "Automation skipped a chain of automations",
      key: "chain-limit",
      kind: "webhook",
      send: async (sourceId: string) => {
        await deliver(sourceId, { chainDepth: 3 });
        await dispatch();
      },
    },
    {
      title: "Automation skipped its owner's private events",
      key: "owner-only",
      kind: "workspace",
      send: async (sourceId: string) => {
        await deliver(sourceId, { data: { visibility: "private" } });
        await dispatch();
      },
    },
  ] as const;
  for (const { title, key, kind, send } of cases) {
    for (const granted of [false, true]) {
      await mayTellInInbox(granted);
      const room = await chat();
      const { taskId, sourceId } = await automation(room, "user_private", kind);
      await send(sourceId);
      const told = await inInbox(taskId);
      expect(await inChat(room)).toEqual(granted ? [] : [`posted ${title}`]);
      expect(told).toMatchObject(
        granted ? [{ title, status: "open", key: `automation-${key}-${taskId}` }] : [],
      );
      expect(told).toHaveLength(granted ? 1 : 0);
      // Read in the inbox, it can't say "this chat".
      expect(told[0]?.body ?? "").not.toContain("this chat");
      // A shared automation says it in the chat, also after the grant.
      const open = await automation(room, "workspace_shared", kind);
      await send(open.sourceId);
      expect((await inChat(room)).at(-1)).toBe(`posted ${title}`);
      expect(await inInbox(open.taskId)).toEqual([]);
    }
  }
});

test("deleting the automation settles its notices, and opens no new one", async () => {
  await mayTellInInbox(true);
  const room = await chat();
  const { taskId } = await automation(room, "user_private");
  const other = await automation(room, "user_private");
  await triggerNotice(taskId, room, true);
  await triggerNotice(other.taskId, room, true);
  await deleteScheduledTask(client.db, space.workspaceId, taskId);
  expect(await inInbox(taskId)).toMatchObject([{ status: "resolved" }]);
  expect(await inInbox(other.taskId)).toMatchObject([{ status: "open" }]);
  // A late notice doesn't open one for a deleted automation.
  await triggerNotice(taskId, room, true);
  expect(await inInbox(taskId)).toMatchObject([{ status: "resolved" }]);
});

/** Until `request` waits for the backend with this pid, or is done. */
async function whileHeld(pid: number, request: Promise<unknown>) {
  const progress = { done: false };
  void request.finally(() => (progress.done = true)).catch(() => undefined);
  for (let waits = false; !waits && !progress.done; await Bun.sleep(20)) {
    const [row] = await shared.admin`
      with recursive behind(pid) as (
        select ${pid}::int
        union
        select activity.pid from pg_stat_activity activity, behind
        where behind.pid = any (pg_blocking_pids(activity.pid))
      ) select count(*) > 1 as waits from behind`;
    waits = row!.waits;
  }
}

async function backend(tx: { unsafe: typeof shared.admin.unsafe }): Promise<number> {
  const [row] = await tx.unsafe("select pg_backend_pid() as pid");
  return row!.pid as number;
}

test("a notice written while its automation is being deleted never stays open", async () => {
  await mayTellInInbox(true);
  const room = await chat();
  const open = async (taskId: string) =>
    (await inInbox(taskId)).filter((item) => item.status === "open");

  // The notice has read the automation and is about to write; the deletion
  // starts. An uncommitted item under its key holds the notice there.
  const noticeFirst = await automation(room, "user_private");
  let notice!: Promise<unknown>;
  let deletion!: Promise<unknown>;
  await shared.admin
    .begin(async (tx) => {
      await tx`insert into opengeni_private.inbox_items (account_id, workspace_id,
          recipient_subject_id, kind, source_key, title, subtitle, body, link, urgency)
        values (${space.accountId}, ${space.workspaceId}, ${space.subjectId}, 'notification',
          ${`automation-trigger-${noticeFirst.taskId}`}, 'Held', '', '',
          '{"url":"/","label":"Open"}'::jsonb, 'normal')`;
      const pid = await backend(tx);
      notice = triggerNotice(noticeFirst.taskId, room, true);
      await whileHeld(pid, notice);
      deletion = deleteScheduledTask(client.db, space.workspaceId, noticeFirst.taskId);
      // Behind the notice, or, were the automation not locked, done.
      await Promise.race([deletion, Bun.sleep(1_000)]);
      throw new Error("let go");
    })
    .catch((error: Error) => expect(error.message).toBe("let go"));
  await Promise.all([notice, deletion]);

  // The deletion has settled the notices and is about to commit.
  const deletionFirst = await automation(room, "user_private");
  await shared.admin.begin(async (tx) => {
    await tx`update scheduled_tasks set status = 'paused', deleted_at = now()
      where id = ${deletionFirst.taskId}`;
    notice = triggerNotice(deletionFirst.taskId, room, true);
    await whileHeld(await backend(tx), notice);
  });
  await notice;
  expect({
    noticeFirst: await open(noticeFirst.taskId),
    deletionFirst: await open(deletionFirst.taskId),
  }).toEqual({ noticeFirst: [], deletionFirst: [] });
});

test("a trigger that works again settles its notice when the automation's chat is gone", async () => {
  await mayTellInInbox(true);
  const room = await chat();
  const { taskId } = await automation(room, "user_private");
  await triggerNotice(taskId, room, true);
  expect(await inInbox(taskId)).toMatchObject([{ status: "open" }]);
  await triggerNotice(taskId, null, true);
  expect(await inInbox(taskId)).toMatchObject([{ status: "open" }]);
  await triggerNotice(taskId, null, false);
  expect(await inInbox(taskId)).toMatchObject([{ status: "resolved" }]);
});

test("the routine reaches only the workspace it is called from, and only its own notices", async () => {
  await mayTellInInbox(true);
  const room = await chat();
  const { taskId } = await automation(room, "user_private");
  const call = (workspaceId: string, kind: string | null, title: string | null) =>
    shared.admin.begin(async (tx) => {
      await tx`set local role opengeni_app`;
      await tx`select set_config('opengeni.workspace_id', ${workspaceId}, true)`;
      const [row] = await tx`select opengeni_private.sync_automation_event_inbox_notice_v1(
        ${taskId}::uuid, ${kind}, ${title}, 'Body') as told`;
      return row!.told as number;
    });
  expect(await call(randomUUID(), "trigger", "Title")).toBe(0);
  expect(await inInbox(taskId)).toEqual([]);
  await expect(call(space.workspaceId, "other", "Title")).rejects.toThrow("Unknown automation");
  await expect(call(space.workspaceId, null, "Title")).rejects.toThrow("Unknown automation");
});
