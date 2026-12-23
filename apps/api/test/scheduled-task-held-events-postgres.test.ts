/**
 * Run and Dismiss for events whose run ended before it worked on them, through
 * the routes, with the database deciding what they start.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { ScheduledTask } from "@opengeni/contracts";
import { eventMatchesTrigger, type ApiRouteDeps } from "@opengeni/core";
import {
  claimEventTriggerDispatch,
  createDb,
  createEventSource,
  createOrganizationApiKey,
  createScheduledTask,
  eventOccurrenceProducerKey,
  markEventOccurrenceStarted,
  recordEventDelivery,
  recordScheduledTaskAdmissionRefusal,
  runHeldEvents,
  setScheduledTaskEvents,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { registerScheduledTaskRoutes } from "../src/routes/scheduled-tasks";
import {
  reviewScheduledTaskBlockerInventory,
  withdrawAnsweredHeldEventsNotice,
} from "../src/scheduled-task-blockers";

setDefaultTimeout(60_000);

let shared: SharedTestDatabase;
let client: DbClient;
const bus = new MemoryEventBus();

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("api-scheduled-held-events");
  if (!acquired) throw new Error("Real PostgreSQL is required");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

/** An automation of the workspace's own whose one event came back a day ago. */
async function fixture() {
  const [account] = await shared.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('held events') returning id`;
  const accountId = account!.id;
  const [workspace] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${accountId}, 'Team') returning id`;
  const workspaceId = workspace!.id;
  await shared.admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspaceId}, ${accountId})`;
  const scope = { accountId, workspaceId };

  const { source } = await createEventSource(client.db, {
    ...scope,
    createdBySubjectId: "scheduler",
    kind: "webhook",
    adapter: "standard",
    name: "Deploys",
    ownerSubjectId: null,
    visibility: "workspace",
    secretEncrypted: "encrypted-secret",
  });
  const task = await createScheduledTask(client.db, {
    ...scope,
    createdBy: { kind: "service", subjectId: "scheduler" },
    name: "When a deploy finishes",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `held-events-${crypto.randomUUID()}`,
    runMode: "new_session_per_run",
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "Check the deploy", resources: [], tools: [], metadata: {} },
    metadata: {},
  });
  await setScheduledTaskEvents(client.db, {
    ...scope,
    taskId: task.id,
    triggers: [
      { sourceId: source.id, eventTypes: ["deploy.*"], conditions: [], includeOwnEvents: false },
    ],
  });
  const body = new TextEncoder().encode("{}");
  await recordEventDelivery(client.db, {
    ...scope,
    sourceId: source.id,
    status: "accepted",
    reason: null,
    dedupeKey: crypto.randomUUID(),
    body,
    bodyBytes: body.byteLength,
    bodySha256: createHash("sha256").update(body).digest("hex"),
    headers: {},
    events: [
      {
        externalId: "d-1",
        streamKey: "",
        type: "deploy.finished",
        occurredAt: new Date(),
        subject: "d-1",
        summary: "Deploy d-1 finished",
        url: null,
        actor: { kind: "person", name: "Ada" },
        data: {},
        dataTruncated: false,
        gapBefore: false,
      },
    ],
    match: eventMatchesTrigger,
    settleMs: 0,
  });
  const { start } = await claimEventTriggerDispatch(client.db, workspaceId, task.id);
  await markEventOccurrenceStarted(client.db, workspaceId, start[0]!.id);
  await recordScheduledTaskAdmissionRefusal(client.db, {
    workspaceId,
    taskId: task.id,
    taskAuthorityRevision: task.authorityRevision,
    taskExecutionDigest: task.executionDigest,
    triggerType: "event",
    producerKey: eventOccurrenceProducerKey(start[0]!.id),
    reason: "insufficient_credits",
    retryable: true,
  });
  await shared.admin`update scheduled_task_event_inbox
    set created_at = now() - interval '25 hours', retry_at = null where task_id = ${task.id}`;

  const caller = async (permissions: string[]) => {
    const token = crypto.randomUUID();
    await createOrganizationApiKey(client.db, {
      accountId,
      name: "Held events",
      prefix: "test",
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: permissions as never,
    });
    return async (action: "run" | "dismiss") => {
      const response = await app.request(
        `/v1/workspaces/${workspaceId}/scheduled-tasks/${task.id}/held-events/${action}`,
        { method: "POST", headers: { authorization: `Bearer ${token}` } },
      );
      return {
        status: response.status,
        body: (await response.json()) as ScheduledTask & { message?: string },
      };
    };
  };
  const app = new Hono();
  app.onError((error, context) =>
    context.json(
      { message: error.message },
      error instanceof HTTPException ? (error.status as never) : 500,
    ),
  );
  registerScheduledTaskRoutes(app, {
    settings: testSettings({ productAccessMode: "managed", sandboxBackend: "none" }),
    db: client.db,
    bus,
    workflowClient: {},
    objectStorage: null,
  } as unknown as ApiRouteDeps);
  await reviewScheduledTaskBlockerInventory({ db: client.db, bus });
  const review = async () => {
    const [row] = await shared.admin`select state from scheduled_task_blocker_reviews
      where task_id = ${task.id}`;
    return row?.state;
  };
  const claim = async () =>
    (await claimEventTriggerDispatch(client.db, workspaceId, task.id)).start.length;
  return { task, caller, review, claim };
}

const ALL = ["workspace:read", "scheduled_tasks:manage", "scheduled_tasks:run"];

test("Run starts the waiting events once and withdraws the notice about them", async () => {
  const { caller, review, claim } = await fixture();
  expect(await review()).toBe("notified");
  expect(await claim()).toBe(0);
  const request = await caller(ALL);
  const { status, body } = await request("run");
  expect(status).toBe(202);
  expect(body.events?.held).toMatchObject({ waiting: 0, retrying: 1 });
  expect(await review()).toBe("clear");
  // Asked twice, they still start once.
  expect((await request("run")).status).toBe(202);
  expect(await claim()).toBe(1);
  expect(await claim()).toBe(0);
  expect((await request("run")).body.events?.held).toBeUndefined();
  expect(await claim()).toBe(0);
});

test("Dismiss leaves them out for good", async () => {
  const { caller, review, claim } = await fixture();
  const request = await caller(ALL);
  const { status, body } = await request("dismiss");
  expect(status).toBe(200);
  expect(body.events?.held).toBeUndefined();
  expect(await review()).toBe("clear");
  await request("run");
  expect(await claim()).toBe(0);
});

test("a paused automation says to turn it on first, and keeps the events", async () => {
  const { task, caller, claim } = await fixture();
  await shared.admin`update scheduled_tasks set status = 'paused' where id = ${task.id}`;
  const request = await caller(ALL);
  const { status, body } = await request("run");
  expect(status).toBe(409);
  expect(body.message).toContain("Turn it on first");
  const [refused] = await shared.admin`select billing_origin from scheduled_tasks
    where id = ${task.id}`;
  expect(refused!.billing_origin).toBeNull();
  await shared.admin`update scheduled_tasks set status = 'active' where id = ${task.id}`;
  expect((await request("run")).status).toBe(202);
  expect(await claim()).toBe(1);
});

test("a run by hand that stays open tells the owner once that its events wait", async () => {
  const { task, review, claim } = await fixture();
  const owner = `user:owner-${crypto.randomUUID()}`;
  // Its only run is one started by hand, which nobody has answered for a day.
  const [open] = await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_tasks set owner_subject_id = ${owner} where id = ${task.id}`;
    await tx`delete from scheduled_task_blocker_reviews where task_id = ${task.id}`;
    await tx`update scheduled_task_event_settings set once = true, armed_at = now() - interval '26 hours',
      completed_at = null where task_id = ${task.id}`;
    await tx`update scheduled_task_event_inbox set retry_at = now(), told_at = null, occurrence_id = null
      where task_id = ${task.id}`;
    await tx`delete from scheduled_task_event_occurrences where task_id = ${task.id}`;
    return await tx`update scheduled_task_runs set trigger_type = 'manual', producer_key = 'by-hand',
      status = 'queued', error = null, admission_refusal = null,
      accepted_execution_snapshot = '{}'::jsonb
      where task_id = ${task.id} returning id`;
  });
  const notices = () => shared.admin`select body, status, content_version
    from opengeni_private.inbox_items where recipient_subject_id = ${owner}`;
  for (let round = 0; round < 3; round += 1) {
    await shared.admin`update scheduled_task_event_settings set dispatch_due_at = now()
      where task_id = ${task.id}`;
    expect(await claim()).toBe(0);
    await reviewScheduledTaskBlockerInventory({ db: client.db, bus });
  }
  const told = await notices();
  expect(told).toHaveLength(1);
  expect(told[0]).toMatchObject({ status: "open", content_version: 1 });
  expect(told[0]!.body).toBe(
    "This automation runs once, and its run was still open. 1 event wasn't handled within 24 hours and isn't tried again by itself. Open the automation to run or dismiss it.",
  );
  const [blocked] = await shared.admin`select blocked_run_id from scheduled_task_blocker_reviews
    where task_id = ${task.id}`;
  expect(blocked!.blocked_run_id).toBe(open!.id);
  // As the Run route does for its owner.
  expect(await runHeldEvents(client.db, { workspaceId: task.workspaceId, taskId: task.id })).toBe(
    1,
  );
  await withdrawAnsweredHeldEventsNotice({ db: client.db, bus }, task.workspaceId, task.id);
  expect(await review()).toBe("clear");
  expect((await notices())[0]!.status).toBe("resolved");
  expect(await claim()).toBe(1);
});

test("each needs its own permission", async () => {
  const { caller, claim } = await fixture();
  expect((await (await caller(["workspace:read", "scheduled_tasks:run"]))("dismiss")).status).toBe(
    403,
  );
  expect((await (await caller(["workspace:read", "scheduled_tasks:manage"]))("run")).status).toBe(
    403,
  );
  expect(await claim()).toBe(0);
});

test("only its owner runs or dismisses the events of a person's automation", async () => {
  const { task, caller, claim } = await fixture();
  await shared.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_tasks set owner_subject_id = 'user:someone' where id = ${task.id}`;
  });
  const request = await caller(ALL);
  expect((await request("run")).status).toBe(403);
  expect((await request("dismiss")).status).toBe(403);
  expect(await claim()).toBe(0);
});
