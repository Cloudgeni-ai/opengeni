import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  createEventSource,
  createScheduledTask,
  listDueEventTriggerTasks,
  recordEventDelivery,
  setEventStreamTriggerStatus,
  setScheduledTaskEvents,
  withWorkspaceRls,
  type DbClient,
  type EventTriggerMatcher,
  type StoredEventInput,
} from "../src";
import { rawRows } from "../src/database";
import { migrate } from "../src/migrate";

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("event-delivery-recovery-postgres");
  if (!shared) throw new Error("Real PostgreSQL is required");
  await migrate(shared.adminUrl);
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

const match: EventTriggerMatcher = (candidate, trigger) =>
  trigger.eventTypes.some((pattern) => pattern === "*" || pattern === candidate.type);

const everything = { eventTypes: ["*"], conditions: [], includeOwnEvents: false };

async function workspace() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: suffix,
    accountName: "Event triggers",
    workspaceExternalSource: "test",
    workspaceExternalId: suffix,
    workspaceName: "Event triggers",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: `subject-${suffix}`,
  };
}

type Space = Awaited<ReturnType<typeof workspace>>;

async function automation(space: Space, sourceId: string) {
  const task = await createScheduledTask(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    name: "When something happens",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `schedule-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "buffer_one",
    agentConfig: {
      prompt: "Look at what happened",
      resources: [],
      tools: [],
      metadata: {},
    },
    metadata: {},
    createdBy: { kind: "service", subjectId: "scheduler" },
  } as Parameters<typeof createScheduledTask>[1]);
  await setScheduledTaskEvents(client.db, {
    ...space,
    taskId: task.id,
    triggers: [{ sourceId, ...everything }],
  });
  return task;
}

async function webhookSource(space: Space) {
  const { source } = await createEventSource(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    createdBySubjectId: space.subjectId,
    kind: "webhook",
    adapter: "standard",
    name: "Deploys",
    ownerSubjectId: space.subjectId,
    visibility: "workspace",
    secretEncrypted: "encrypted-secret",
  });
  return source;
}

function event(type: string, overrides: Partial<StoredEventInput> = {}): StoredEventInput {
  return {
    externalId: null,
    streamKey: "",
    type,
    occurredAt: new Date(),
    subject: "deploy-1",
    summary: `${type} happened`,
    url: null,
    actor: { kind: "person", name: "Ada" },
    data: { id: "deploy-1" },
    dataTruncated: false,
    gapBefore: false,
    ...overrides,
  };
}

async function deliver(
  space: Space,
  sourceId: string,
  events: StoredEventInput[],
  dedupeKey = `webhook-id:${crypto.randomUUID()}`,
) {
  const body = new TextEncoder().encode(
    JSON.stringify({ events: events.map((entry) => entry.type) }),
  );
  return recordEventDelivery(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    sourceId,
    status: "accepted",
    reason: null,
    dedupeKey,
    body,
    bodyBytes: body.byteLength,
    bodySha256: createHash("sha256").update(body).digest("hex"),
    headers: { "webhook-id": dedupeKey },
    events,
    match,
    settleMs: 0,
  });
}

async function inboxStatuses(space: Space, taskId: string) {
  return (
    await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      rawRows<{ status: string }>(
        scoped,
        sql`select status from scheduled_task_event_inbox where task_id = ${taskId}`,
      ),
    )
  ).map((row) => row.status);
}

describe("a source that works again", () => {
  test("an event that arrives while its trigger is still blocked starts the automation", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const task = await automation(space, source.id);
    // What a feed does while its source doesn't answer. It stores the missed
    // events first and marks the trigger active only after that.
    const stream = { sourceId: source.id, streamKey: "" };
    const notices = await setEventStreamTriggerStatus(
      client.db,
      space.workspaceId,
      stream,
      "blocked",
      { text: "Reconnect it", code: "reconnect" },
    );
    expect(notices.map((notice) => notice.taskId)).toEqual([task.id]);
    await deliver(space, source.id, [event("message.received")]);
    expect(await inboxStatuses(space, task.id)).toEqual(["pending"]);
    await setEventStreamTriggerStatus(client.db, space.workspaceId, stream, "active", null);
    const due = await listDueEventTriggerTasks(client.db, 100);
    expect(due.some((entry) => entry.taskId === task.id)).toBe(true);
  });

  test("a trigger that is turned off still starts nothing", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const task = await automation(space, source.id);
    await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.execute(
        sql`update event_triggers set status = 'disabled', status_reason = 'Turned off' where task_id = ${task.id}`,
      ),
    );
    await deliver(space, source.id, [event("message.received")]);
    expect(await inboxStatuses(space, task.id)).toEqual([]);
  });
});
