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
  listEventDeliveries,
  listInboundEvents,
  rearmScheduledTaskEvents,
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
  createdGraceMs?: number,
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
    ...(createdGraceMs === undefined ? {} : { createdGraceMs }),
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

  test("only automations that were listening when it happened hear a missed event", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const resumedLater = await automation(space, source.id);
    const alwaysOn = await automation(space, source.id);
    const missed = event("message.received", { occurredAt: new Date() });
    await Bun.sleep(20);
    // Paused when the event happened, and resumed before the source recovered.
    await rearmScheduledTaskEvents(client.db, space.workspaceId, resumedLater.id);
    const createdLater = await automation(space, source.id);
    const stream = { sourceId: source.id, streamKey: "" };
    await setEventStreamTriggerStatus(client.db, space.workspaceId, stream, "blocked", {
      text: "Reconnect it",
      code: "reconnect",
    });
    await deliver(space, source.id, [missed]);
    expect(await inboxStatuses(space, resumedLater.id)).toEqual([]);
    expect(await inboxStatuses(space, alwaysOn.id)).toEqual(["pending"]);
    expect(await inboxStatuses(space, createdLater.id)).toEqual([]);
    await deliver(space, source.id, [event("message.received")]);
    expect(await inboxStatuses(space, resumedLater.id)).toEqual(["pending"]);
    expect(await inboxStatuses(space, createdLater.id)).toEqual(["pending"]);
  });

  test("a source with rough times keeps its grace for a blocked trigger, not past a resume", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const created = await automation(space, source.id);
    const resumed = await automation(space, source.id);
    await Bun.sleep(20);
    await rearmScheduledTaskEvents(client.db, space.workspaceId, resumed.id);
    await setEventStreamTriggerStatus(
      client.db,
      space.workspaceId,
      { sourceId: source.id, streamKey: "" },
      "blocked",
      { text: "Reconnect it", code: "reconnect" },
    );
    const before = (ms: number) =>
      event("message.received", { occurredAt: new Date(Date.now() - ms) });
    await deliver(space, source.id, [before(10 * 60_000)], undefined, 2 * 60_000);
    expect(await inboxStatuses(space, created.id)).toEqual([]);
    await deliver(space, source.id, [before(60_000)], undefined, 2 * 60_000);
    expect(await inboxStatuses(space, created.id)).toEqual(["pending"]);
    expect(await inboxStatuses(space, resumed.id)).toEqual([]);
  });
});

describe("event and delivery lists", () => {
  /** Every row the pages return, in order. */
  async function everyPage<Row>(
    read: (cursor: string | null) => Promise<{ rows: Row[]; nextCursor: string | null }>,
  ) {
    const rows: Row[] = [];
    let cursor: string | null = null;
    do {
      const page = await read(cursor);
      rows.push(...page.rows);
      cursor = page.nextCursor;
    } while (cursor && rows.length < 50);
    return rows;
  }

  test("pages keep every event that arrived together", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const types = Array.from({ length: 7 }, (_, index) => `deploy.step_${index}`);
    await deliver(
      space,
      source.id,
      types.map((type) => event(type)),
    );
    const listed = await everyPage(async (cursor) => {
      const page = await listInboundEvents(client.db, space.workspaceId, {
        sourceIds: [source.id],
        limit: 3,
        cursor,
      });
      return { rows: page.events, nextCursor: page.nextCursor };
    });
    expect(listed.map((entry) => entry.type).sort()).toEqual(types);
  });

  test("pages keep every delivery stored within one millisecond", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    for (let index = 0; index < 5; index += 1) await deliver(space, source.id, [event("ping")]);
    // Distinct microseconds of one millisecond, newest first below.
    await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.execute(sql`
        update event_deliveries as delivery
        set received_at = '2026-12-01T10:00:00.123Z'::timestamptz
          + numbered.position * interval '100 microseconds'
        from (
          select id, row_number() over (order by id) as position
          from event_deliveries where source_id = ${source.id}
        ) numbered
        where delivery.id = numbered.id`),
    );
    const read = async (cursor: string | null, limit = 2) => {
      const page = await listEventDeliveries(client.db, space.workspaceId, source.id, {
        limit,
        cursor,
      });
      return { rows: page.deliveries.map((entry) => entry.id), nextCursor: page.nextCursor };
    };
    const all = (await read(null, 50)).rows;
    expect(all).toHaveLength(5);
    expect(await everyPage(read)).toEqual(all);
  });

  test("a cursor from an older server still continues the list", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    await deliver(space, source.id, [event("ping")]);
    const cursor = (at: string) =>
      Buffer.from(`${at}|${crypto.randomUUID()}`, "utf8").toString("base64url");
    const list = async (at: string) =>
      (
        await listInboundEvents(client.db, space.workspaceId, {
          sourceIds: [source.id],
          limit: 5,
          cursor: cursor(at),
        })
      ).events.length;
    expect(await list("2999-01-01T00:00:00.000Z")).toBe(1);
    expect(await list("2000-01-01T00:00:00.000Z")).toBe(0);
  });
});
