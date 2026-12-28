import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Settings } from "@opengeni/config";
import { eventMatchesTrigger } from "@opengeni/core";
import {
  bootstrapWorkspace,
  claimEventTriggerDispatch,
  createDb,
  createEventSource,
  createScheduledTask,
  createSession,
  deleteSessionTreeIfQuiescent,
  eventOccurrenceProducerKey,
  listScheduledTaskRuns,
  markEventOccurrenceStarted,
  recordEventDelivery,
  setScheduledTaskEvents,
  updateScheduledTask,
  withSessionRlsActorContext,
  type DbClient,
  type StoredEventInput,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

// A person's "This workspace" source reads Opengeni as them, so it hears their
// private meetings and chats too. A shared automation of theirs must not carry
// such an event into a chat the whole workspace can open.

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-owner-only-event-run");
  if (!shared) {
    available = false;
    console.warn("[worker-owner-only-event-run] PostgreSQL unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

function activities() {
  const settings: Settings = testSettings({
    databaseUrl: shared!.appUrl,
    sandboxBackend: "none",
    eventTriggersEnabled: true,
  });
  return createScheduledTaskActivities(
    async () =>
      ({
        settings,
        db: client.db,
        bus: new MemoryEventBus(),
        wakeSessionWorkflow: async () => undefined,
      }) as unknown as ActivityServices,
  );
}

async function workspace() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `owner-only-account-${suffix}`,
    accountName: "Owner-only account",
    workspaceExternalSource: "test",
    workspaceExternalId: `owner-only-workspace-${suffix}`,
    workspaceName: "Owner-only workspace",
    subjectId: `user:owner-only-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const [personal] = await shared!
    .admin`insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal owner-only fixture') returning id`;
  await shared!
    .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${grant.accountId}, ${grant.subjectId}, 'active', ${personal!.id})`;
  return grant;
}

type Grant = Awaited<ReturnType<typeof workspace>>;

/** A shared automation of the owner's: "When a meeting's transcript is ready", on their "This workspace". */
async function transcriptWatcher(
  grant: Grant,
  runMode: "new_session_per_run" | "reusable_session" | "existing_session" = "new_session_per_run",
  visibility: "private" | "workspace" = "workspace",
  targetSessionId?: string,
) {
  const { source } = await createEventSource(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    createdBySubjectId: grant.subjectId,
    kind: "workspace",
    name: "This workspace",
    ownerSubjectId: grant.subjectId,
    visibility: "private",
  });
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    ownerSubjectId: grant.subjectId,
    visibility: visibility === "private" ? "user_private" : "workspace_shared",
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    name: "Summarize meetings",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `owner-only-${crypto.randomUUID()}`,
    runMode,
    ...(targetSessionId ? { targetSessionId } : {}),
    overlapPolicy: "buffer_one",
    agentConfig: { prompt: "Summarize the meeting", resources: [], tools: [], metadata: {} },
    metadata: {},
  } as Parameters<typeof createScheduledTask>[1]);
  expect(task.visibility).toBe(visibility);
  await setScheduledTaskEvents(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    taskId: task.id,
    triggers: [
      {
        sourceId: source.id,
        eventTypes: ["recording.transcript.ready"],
        conditions: [],
        includeOwnEvents: false,
      },
    ],
  });
  return { source, task };
}

/** A chat of the owner's that an automation continues. */
async function ownersChat(grant: Grant, visibility: "user_private" | "workspace_shared") {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    visibility,
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    subjectId: grant.subjectId,
    initialMessage: "",
    resources: [],
    tools: [],
    metadata: {},
    model: testSettings().openaiModel,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  expect((await chatOf(session.id)).visibility).toBe(visibility);
  return session;
}

function transcriptReady(title: string, visibility: "private" | "workspace"): StoredEventInput {
  const recordingId = crypto.randomUUID();
  return {
    externalId: `recording:${recordingId}:transcript`,
    streamKey: "",
    type: "recording.transcript.ready",
    occurredAt: new Date(Date.now() - 1_000),
    subject: title,
    summary: `Transcript ready: ${title}`,
    url: null,
    actor: { kind: "unknown", name: null },
    data: { visibility, recordingId, title },
    dataTruncated: false,
    gapBefore: false,
  };
}

async function deliver(grant: Grant, sourceId: string, event: StoredEventInput) {
  const body = new TextEncoder().encode(JSON.stringify([event.externalId]));
  const dedupeKey = `webhook-id:${crypto.randomUUID()}`;
  await recordEventDelivery(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sourceId,
    status: "accepted",
    reason: null,
    dedupeKey,
    body,
    bodyBytes: body.byteLength,
    bodySha256: createHash("sha256").update(body).digest("hex"),
    headers: { "webhook-id": dedupeKey },
    events: [event],
    match: eventMatchesTrigger,
    settleMs: 0,
  });
}

async function fire(grant: Grant, sourceId: string, taskId: string, event: StoredEventInput) {
  await deliver(grant, sourceId, event);
  const dispatch = await claimEventTriggerDispatch(client.db, grant.workspaceId, taskId);
  expect(dispatch.start).toHaveLength(1);
  const occurrence = dispatch.start[0]!;
  await markEventOccurrenceStarted(client.db, grant.workspaceId, occurrence.id);
  const result = await activities().dispatchScheduledTaskRun({
    workspaceId: grant.workspaceId,
    taskId,
    triggerType: "event",
    producerKey: eventOccurrenceProducerKey(occurrence.id),
  });
  const [run] = await listScheduledTaskRuns(client.db, grant.workspaceId, taskId, 1);
  return { result, run: run! };
}

async function chatOf(sessionId: string) {
  const [row] = await shared!.admin<{ visibility: string; owner_subject_id: string | null }[]>`
    select visibility, owner_subject_id from sessions where id = ${sessionId}`;
  return row!;
}

describe("an event only the automation's owner may see", () => {
  test("its run stays hidden from others when the Only me chat is deleted", async () => {
    if (!available) return;
    const grant = await workspace();
    const { source, task } = await transcriptWatcher(grant);
    const { run } = await fire(
      grant,
      source.id,
      task.id,
      transcriptReady("Salary talk", "private"),
    );
    const colleague = `user:owner-only-colleague-${crypto.randomUUID()}`;
    const [personal] = await shared!
      .admin`insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal colleague fixture') returning id`;
    await shared!
      .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${grant.accountId}, ${colleague}, 'active', ${personal!.id})`;
    await shared!
      .admin`insert into workspace_memberships (account_id, workspace_id, subject_id, role) values (${grant.accountId}, ${grant.workspaceId}, ${colleague}, 'member')`;
    const runsAs = async (subjectId: string) =>
      await withSessionRlsActorContext({ subjectId }, async () =>
        (await listScheduledTaskRuns(client.db, grant.workspaceId, task.id)).map((seen) => seen.id),
      );
    expect(await runsAs(colleague)).toEqual([]);
    // Pausing settles the run, which nothing has claimed.
    await updateScheduledTask(client.db, grant.workspaceId, task.id, { status: "paused" });
    await shared!.admin`update sessions set status = 'idle' where id = ${run.sessionId}`;
    expect(
      await deleteSessionTreeIfQuiescent(client.db, {
        workspaceId: grant.workspaceId,
        subjectId: grant.subjectId,
        sessionId: run.sessionId!,
      }),
    ).toMatchObject({ status: "deleted" });
    expect(await runsAs(colleague)).toEqual([]);
    expect(await runsAs(grant.subjectId)).toEqual([run.id]);
  });

  test("a shared automation runs on the owner's private meeting in an Only me chat", async () => {
    if (!available) return;
    const grant = await workspace();
    const { source, task } = await transcriptWatcher(grant);
    const { result, run } = await fire(
      grant,
      source.id,
      task.id,
      transcriptReady("Salary talk", "private"),
    );
    expect(result).toMatchObject({ action: "start" });
    expect(run.sessionId).toBeTruthy();
    expect(await chatOf(run.sessionId!)).toEqual({
      visibility: "user_private",
      owner_subject_id: grant.subjectId,
    });
  });

  test("a meeting the workspace can see still runs in the automation's shared chat", async () => {
    if (!available) return;
    const grant = await workspace();
    const { source, task } = await transcriptWatcher(grant);
    const { result, run } = await fire(
      grant,
      source.id,
      task.id,
      transcriptReady("Standup", "workspace"),
    );
    expect(result).toMatchObject({ action: "start" });
    expect((await chatOf(run.sessionId!)).visibility).toBe("workspace_shared");
  });

  test("an automation that keeps one shared chat leaves the private meeting out", async () => {
    if (!available) return;
    const grant = await workspace();
    const { source, task } = await transcriptWatcher(grant, "reusable_session");
    // Left out when claimed, before it is batched with shared events or counted.
    await deliver(grant, source.id, transcriptReady("Salary talk", "private"));
    await deliver(grant, source.id, transcriptReady("Budget review", "private"));
    const withheld = await claimEventTriggerDispatch(client.db, grant.workspaceId, task.id);
    expect(withheld.start).toHaveLength(0);
    // No chat exists yet for a notice to live on.
    expect(withheld.ownerOnlyNotice).toBeNull();
    const runs = await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 10);
    // One receipt for the streak, naming no meeting.
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "skipped",
      sessionId: null,
      error: "owner_only_event",
    });

    // A meeting the workspace can see still runs in the automation's chat.
    const { result, run } = await fire(
      grant,
      source.id,
      task.id,
      transcriptReady("Standup", "workspace"),
    );
    expect(result).toMatchObject({ action: "start" });
    expect((await chatOf(run.sessionId!)).visibility).toBe("workspace_shared");

    // A later private meeting starts a new streak: one more receipt, and a
    // notice to the owner on the automation's chat.
    await deliver(grant, source.id, transcriptReady("Offer letter", "private"));
    const later = await claimEventTriggerDispatch(client.db, grant.workspaceId, task.id);
    expect(later.start).toHaveLength(0);
    expect(later.ownerOnlyNotice).toEqual({
      taskId: task.id,
      taskName: "Summarize meetings",
      sessionId: run.sessionId!,
      withheldEvents: 1,
    });
    expect(
      (await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 10)).filter(
        (entry) => entry.error === "owner_only_event",
      ),
    ).toHaveLength(2);
  });

  test("an automation that continues a shared chat tells its owner once per streak", async () => {
    if (!available) return;
    const grant = await workspace();
    const chat = await ownersChat(grant, "workspace_shared");
    const { source, task } = await transcriptWatcher(
      grant,
      "existing_session",
      "workspace",
      chat.id,
    );
    await deliver(grant, source.id, transcriptReady("Salary talk", "private"));
    await deliver(grant, source.id, transcriptReady("Budget review", "private"));
    const first = await claimEventTriggerDispatch(client.db, grant.workspaceId, task.id);
    expect(first.start).toHaveLength(0);
    expect(first.ownerOnlyNotice).toEqual({
      taskId: task.id,
      taskName: "Summarize meetings",
      sessionId: chat.id,
      withheldEvents: 2,
    });
    // The same streak: the event is still left out and recorded as skipped,
    // without another receipt or notice.
    await deliver(grant, source.id, transcriptReady("One to one", "private"));
    const again = await claimEventTriggerDispatch(client.db, grant.workspaceId, task.id);
    expect(again.start).toHaveLength(0);
    expect(again.ownerOnlyNotice).toBeNull();
    const runs = await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 10);
    expect(runs.map((entry) => entry.error)).toEqual(["owner_only_event"]);
    const [inbox] = await shared!.admin<{ skipped: number }[]>`
      select count(*)::int as skipped from scheduled_task_event_inbox
      where task_id = ${task.id} and status = 'skipped'`;
    expect(inbox!.skipped).toBe(3);
  });

  test("a shared automation that continues its owner's Only me chat runs on the private meeting there", async () => {
    if (!available) return;
    const grant = await workspace();
    const chat = await ownersChat(grant, "user_private");
    const { source, task } = await transcriptWatcher(
      grant,
      "existing_session",
      "workspace",
      chat.id,
    );
    const { result, run } = await fire(
      grant,
      source.id,
      task.id,
      transcriptReady("Salary talk", "private"),
    );
    // Continued in the owner's Only me chat, not skipped.
    expect(result).toMatchObject({ action: "signal", sessionId: chat.id });
    expect(run.error).toBeNull();
    expect(run.sessionId).toBe(chat.id);
    expect((await chatOf(chat.id)).visibility).toBe("user_private");
  });

  test("an Only me automation that keeps one Only me chat runs on the private meeting", async () => {
    if (!available) return;
    const grant = await workspace();
    const { source, task } = await transcriptWatcher(grant, "reusable_session", "private");
    const { result, run } = await fire(
      grant,
      source.id,
      task.id,
      transcriptReady("Salary talk", "private"),
    );
    expect(result).toMatchObject({ action: "start" });
    expect(await chatOf(run.sessionId!)).toEqual({
      visibility: "user_private",
      owner_subject_id: grant.subjectId,
    });
  });
});
