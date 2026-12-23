import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { Settings } from "@opengeni/config";
import type { ScheduledOccurrenceEvents } from "@opengeni/contracts";
import { eventMatchesTrigger } from "@opengeni/core";
import {
  bootstrapWorkspace,
  claimEventTriggerDispatch,
  createDb,
  createEventSource,
  createScheduledTask,
  createSession,
  eventOccurrenceProducerKey,
  getScheduledTask,
  getScheduledTaskBlockers,
  listScheduledTaskRuns,
  listSessionEvents,
  markEventOccurrenceStarted,
  mutateSessionControlInTransaction,
  mutateWorkspaceControlInTransaction,
  recordEventDelivery,
  setScheduledTaskEvents,
  updateScheduledTask,
  withWorkspaceSessionActivityRls,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
  type StoredEventInput,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";
import { reviewScheduledTaskBlockerInventory } from "../../api/src/scheduled-task-blockers";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-scheduled-event-run");
  if (!shared) {
    available = false;
    console.warn("[worker-scheduled-event-run] PostgreSQL unavailable, skipping");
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
    accountExternalId: `event-run-account-${suffix}`,
    accountName: "Event run account",
    workspaceExternalSource: "test",
    workspaceExternalId: `event-run-workspace-${suffix}`,
    workspaceName: "Event run workspace",
    subjectId: `user:event-run-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const [personal] = await shared!
    .admin`insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal event run fixture') returning id`;
  await shared!
    .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${grant.accountId}, ${grant.subjectId}, 'active', ${personal!.id})`;
  return grant;
}

type Grant = Awaited<ReturnType<typeof workspace>>;

async function deployWatcher(grant: Grant, targetSessionId?: string) {
  const { source } = await createEventSource(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    createdBySubjectId: grant.subjectId,
    kind: "webhook",
    adapter: "standard",
    name: "Deploys",
    ownerSubjectId: grant.subjectId,
    visibility: "workspace",
    secretEncrypted: "encrypted-secret",
  });
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    name: "When a deploy finishes",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `event-run-${crypto.randomUUID()}`,
    ...(targetSessionId
      ? { runMode: "existing_session" as const, targetSessionId }
      : { runMode: "new_session_per_run" as const }),
    overlapPolicy: "buffer_one",
    agentConfig: {
      prompt: "Check the deploy",
      resources: [],
      tools: [],
      metadata: {},
    },
    metadata: {},
  });
  await setScheduledTaskEvents(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    taskId: task.id,
    triggers: [
      {
        sourceId: source.id,
        eventTypes: ["deploy.*"],
        conditions: [],
        includeOwnEvents: false,
      },
    ],
  });
  return { source, task };
}

function deployEvent(id: string, secondsAgo: number): StoredEventInput {
  return {
    externalId: id,
    streamKey: "",
    type: "deploy.finished",
    occurredAt: new Date(Date.now() - secondsAgo * 1_000),
    subject: id,
    summary: `Deploy ${id} finished`,
    url: "https://deploys.example.com/" + id,
    actor: { kind: "person", name: "Ada" },
    data: { id, environment: "production" },
    dataTruncated: false,
    gapBefore: false,
  };
}

async function deliver(grant: Grant, sourceId: string, events: StoredEventInput[]) {
  const body = new TextEncoder().encode(JSON.stringify(events.map((event) => event.externalId)));
  const dedupeKey = `webhook-id:${crypto.randomUUID()}`;
  return recordEventDelivery(client.db, {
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
    events,
    match: eventMatchesTrigger,
    settleMs: 0,
  });
}

describe("event runs", () => {
  test("the run's chat update carries the events that caused it", async () => {
    if (!available) return;
    const grant = await workspace();
    const { source, task } = await deployWatcher(grant);
    await deliver(grant, source.id, [deployEvent("d-2", 1), deployEvent("d-1", 2)]);

    const dispatch = await claimEventTriggerDispatch(client.db, grant.workspaceId, task.id);
    expect(dispatch.start).toHaveLength(1);
    const occurrence = dispatch.start[0]!;
    await markEventOccurrenceStarted(client.db, grant.workspaceId, occurrence.id);

    const result = await activities().dispatchScheduledTaskRun({
      workspaceId: grant.workspaceId,
      taskId: task.id,
      triggerType: "event",
      producerKey: eventOccurrenceProducerKey(occurrence.id),
    });
    expect(result).toMatchObject({ action: "start" });
    const [run] = await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 1);
    expect(run).toMatchObject({ triggerType: "event" });
    // The chat is told the automation's name; only the agent reads its instructions.
    const pending = (await listSessionEvents(client.db, grant.workspaceId, run!.sessionId!)).find(
      (event) => event.type === "system.update.pending",
    );
    expect(pending?.payload).toMatchObject({
      kind: "scheduled_occurrence",
      summary: "When a deploy finishes",
    });

    const [update] = await shared!.admin<
      { payload: { text: string; events?: ScheduledOccurrenceEvents } }[]
    >`select payload from session_system_updates
      where scheduled_task_run_id = ${run!.id} and kind = 'scheduled_occurrence'`;
    expect(update?.payload.text).toBe("Check the deploy");
    expect(update?.payload.events).toMatchObject({
      occurrenceId: occurrence.id,
      eventCount: 2,
      gapBefore: false,
      events: [
        {
          type: "deploy.finished",
          subject: "d-1",
          summary: "Deploy d-1 finished",
          data: { id: "d-1", environment: "production" },
          dataTruncated: false,
        },
        { subject: "d-2", data: { id: "d-2", environment: "production" } },
      ],
    });

    // The database proves the update against the run's own occurrence: an
    // altered summary, count or occurrence is refused; only data excerpts vary.
    const copy = async (events: unknown) =>
      shared!.admin`insert into session_system_updates
        select (jsonb_populate_record(null::session_system_updates, to_jsonb(update_row)
          || jsonb_build_object('id', gen_random_uuid(),
            'payload', update_row.payload || jsonb_build_object('events', ${shared!.admin.json(events as never)}::jsonb)))).*
        from session_system_updates update_row
        where update_row.scheduled_task_run_id = ${run!.id} and update_row.kind = 'scheduled_occurrence'`;
    const carried = update!.payload.events!;
    const refused = "scheduled occurrence events differ from the run's occurrence";
    await expect(
      copy({
        ...carried,
        events: [{ ...carried.events[0]!, summary: "Deploy d-1 failed" }, carried.events[1]],
      }),
    ).rejects.toThrow(refused);
    await expect(copy({ ...carried, eventCount: 1 })).rejects.toThrow(refused);
    await expect(copy({ ...carried, occurrenceId: crypto.randomUUID() })).rejects.toThrow(refused);
    await expect(copy({ ...carried, events: [...carried.events].reverse() })).rejects.toThrow(
      refused,
    );
    await expect(copy({ ...carried, extra: true })).rejects.toThrow(refused);
    // A different data excerpt passes the guard and stops at the run's single update.
    await expect(
      copy({
        ...carried,
        events: [{ ...carried.events[0]!, data: { trimmed: true } }],
      }),
    ).rejects.not.toThrow(refused);
  });

  test("a scheduled run of the same automation carries no events", async () => {
    if (!available) return;
    const grant = await workspace();
    const { task } = await deployWatcher(grant);
    const result = await activities().dispatchScheduledTaskRun({
      workspaceId: grant.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey: `event-run-scheduled-${crypto.randomUUID()}`,
    });
    expect(result.action).toBe("start");
    const [run] = await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 1);
    const [update] = await shared!.admin<{ payload: Record<string, unknown> }[]>`
      select payload from session_system_updates
      where scheduled_task_run_id = ${run!.id} and kind = 'scheduled_occurrence'`;
    expect(update?.payload).toBeDefined();
    expect("events" in update!.payload).toBe(false);
  });
});

/** Pauses (or resumes) every chat of the workspace, as its person does. */
async function controlWorkspace(
  grant: Grant,
  action: "pause" | "resume",
  expectedRevision: number,
) {
  await withWorkspaceSessionActivityRls(client.db, grant.workspaceId!, (db) =>
    db.transaction((tx) =>
      mutateWorkspaceControlInTransaction(tx as unknown as typeof db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        actor: { type: "human", subjectId: grant.subjectId },
        action,
        reason: "maintenance",
        operationKey: `${action}:${crypto.randomUUID()}`,
        expectedRevision,
      }),
    ),
  );
}

/** A chat for an automation to keep, and its person's Pause or Resume of it. */
async function keptChat(grant: Grant) {
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "Watch the deploys",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: grant.subjectId },
  });
  const control = (action: "pause" | "resume") =>
    withWorkspaceSubjectSessionActivityRls(
      client.db,
      grant.workspaceId!,
      grant.subjectId,
      async (db) => {
        await mutateSessionControlInTransaction(db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId!,
          sessionId: session.id,
          action,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
        });
      },
    );
  return { id: session.id, control };
}

async function setModel(taskId: string, model: string | null) {
  await shared!.admin`update scheduled_tasks set agent_config = ${
    model === null
      ? shared!.admin`agent_config - 'model'`
      : shared!.admin`agent_config || ${shared!.admin.json({ model })}`
  } where id = ${taskId}`;
}

/** One dispatcher pass and the runs it starts; returns how many it tried. */
async function dispatchDue(grant: Grant, taskId: string): Promise<number> {
  const { start } = await claimEventTriggerDispatch(client.db, grant.workspaceId!, taskId);
  for (const occurrence of start) {
    await markEventOccurrenceStarted(client.db, grant.workspaceId!, occurrence.id);
    const input = {
      workspaceId: grant.workspaceId!,
      taskId,
      triggerType: "event" as const,
      producerKey: eventOccurrenceProducerKey(occurrence.id),
    };
    const result = await activities().dispatchScheduledTaskRun(input);
    // Delivered again, a refused attempt stays refused.
    if (result.action === "blocked") {
      expect((await activities().dispatchScheduledTaskRun(input)).action).toBe("blocked");
    }
  }
  return start.length;
}

/** Lets the time until the next retry pass; null when nothing retries any more. */
async function passUntilRetry(taskId: string): Promise<number | null> {
  const [next] = await shared!.admin<{ seconds: number | null }[]>`
    select extract(epoch from min(retry_at) - now())::float8 as seconds
    from scheduled_task_event_inbox where task_id = ${taskId}`;
  const seconds = next!.seconds;
  if (seconds === null) return null;
  const by = `${Math.max(0, seconds) + 0.01} seconds`;
  await shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update scheduled_task_event_inbox set created_at = created_at - ${by}::interval,
      retry_at = retry_at - ${by}::interval where task_id = ${taskId}`;
    await tx`update scheduled_task_event_occurrences set created_at = created_at - ${by}::interval
      where task_id = ${taskId}`;
    await tx`update scheduled_task_runs set created_at = created_at - ${by}::interval
      where task_id = ${taskId}`;
    await tx`update scheduled_tasks set updated_at = updated_at - ${by}::interval
      where id = ${taskId}`;
  });
  return seconds;
}

const inbox = (taskId: string) =>
  shared!.admin`select status, retry_at from scheduled_task_event_inbox where task_id = ${taskId}`;

describe("events of an automation that can't start", () => {
  test.each([
    "scheduled_workspace_paused",
    "scheduled_model_unavailable",
    "scheduled_session_paused",
    "session_cancelled",
  ])(
    "%s for a day is one run, however often its events are tried",
    async (cause) => {
      const grant = await workspace();
      const chat = cause.includes("session") ? await keptChat(grant) : null;
      const { source, task } = await deployWatcher(grant, chat?.id);
      if (cause === "scheduled_workspace_paused") await controlWorkspace(grant, "pause", 0);
      else if (cause === "scheduled_session_paused") await chat!.control("pause");
      else if (cause === "session_cancelled")
        await shared!.admin`update sessions set status = 'cancelled' where id = ${chat!.id}`;
      else await setModel(task.id, "openai/retired-scheduled-model");
      await deliver(grant, source.id, [deployEvent("d-1", 1)]);
      let attempts = 0;
      let elapsed = 0;
      for (;;) {
        attempts += await dispatchDue(grant, task.id);
        // Two more events come while the first one waits.
        if (attempts === 5 || attempts === 60) {
          await deliver(grant, source.id, [deployEvent(`later-${attempts}`, 0)]);
          attempts += await dispatchDue(grant, task.id);
        }
        const seconds = await passUntilRetry(task.id);
        if (seconds === null) break;
        elapsed += seconds;
      }
      // Tried all day (longer for the later events), and listed once a day.
      expect(elapsed).toBeGreaterThan(23.5 * 3_600);
      expect(attempts).toBeGreaterThan(130);
      const runs = await listScheduledTaskRuns(client.db, grant.workspaceId!, task.id, 200);
      console.info(
        `${cause}: ${attempts} attempts in ${(elapsed / 3_600).toFixed(1)} h, ${runs.length} runs`,
      );
      expect(runs.length).toBe(Math.ceil(elapsed / 86_400));
      for (const run of runs) expect(run.error).toBe(cause);
      // Nothing starts by itself any more; the events wait for a person.
      expect(await inbox(task.id)).toEqual(
        Array.from({ length: 3 }, () => ({ status: "held", retry_at: null })),
      );
      expect(await dispatchDue(grant, task.id)).toBe(0);
    },
    300_000,
  );

  test("once the cause is gone within the day, each event runs once", async () => {
    const grant = await workspace();
    const { source, task } = await deployWatcher(grant);
    await setModel(task.id, "openai/retired-scheduled-model");
    await deliver(grant, source.id, [deployEvent("d-1", 1)]);
    for (let attempt = 0; attempt < 4; attempt += 1) {
      expect(await dispatchDue(grant, task.id)).toBe(1);
      await passUntilRetry(task.id);
    }
    await setModel(task.id, null);
    expect(await dispatchDue(grant, task.id)).toBe(1);
    expect(await dispatchDue(grant, task.id)).toBe(0);
    const runs = await listScheduledTaskRuns(client.db, grant.workspaceId!, task.id, 10);
    expect(runs.map((run) => run.status)).toEqual(["dispatched", "failed"]);
    expect(await inbox(task.id)).toEqual([{ status: "batched", retry_at: null }]);
  }, 120_000);

  /** What the automation says about itself and what its owner's inbox shows, after an API pass. */
  async function reviewed(grant: Grant, taskId: string) {
    await reviewScheduledTaskBlockerInventory({ db: client.db, bus: new MemoryEventBus() });
    const blockers = await getScheduledTaskBlockers(client.db, grant.workspaceId!, [taskId]);
    const inboxNotices = await shared!.admin<{ body: string; status: string }[]>`
      select body, status from opengeni_private.inbox_items
      where account_id = ${grant.accountId} and kind = 'notification'`;
    return {
      status: (await getScheduledTask(client.db, grant.workspaceId!, taskId))!.status,
      state: blockers.get(taskId)?.state ?? null,
      notices: inboxNotices.filter((row) => row.status === "open").map((row) => row.body),
    };
  }

  test("a refused model tells the owner once at the first refusal, and pauses after a day", async () => {
    const grant = await workspace();
    const { source, task } = await deployWatcher(grant);
    await setModel(task.id, "openai/retired-scheduled-model");
    await deliver(grant, source.id, [deployEvent("d-1", 1)]);
    await dispatchDue(grant, task.id);
    const first = await reviewed(grant, task.id);
    expect(first).toMatchObject({ status: "active", state: "notified" });
    expect(first.notices).toHaveLength(1);
    expect(first.notices[0]).toContain("tried again for up to 24 hours");

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await passUntilRetry(task.id);
      expect(await dispatchDue(grant, task.id)).toBe(1);
      expect(await reviewed(grant, task.id)).toEqual(first);
    }
    while ((await passUntilRetry(task.id)) !== null) await dispatchDue(grant, task.id);

    const over = await reviewed(grant, task.id);
    expect(over).toMatchObject({ status: "paused", state: "paused" });
    expect(over.notices).toHaveLength(1);
    expect(over.notices[0]).toContain("1 event wasn't handled within 24 hours");
    expect(await reviewed(grant, task.id)).toEqual(over);
    expect(await inbox(task.id)).toEqual([{ status: "held", retry_at: null }]);
  }, 300_000);

  test("a newer event is still there when the older one makes the automation pause itself", async () => {
    const grant = await workspace();
    const { source, task } = await deployWatcher(grant);
    await setModel(task.id, "openai/retired-scheduled-model");
    await deliver(grant, source.id, [deployEvent("d-1", 1)]);
    do await dispatchDue(grant, task.id);
    while ((await passUntilRetry(task.id)) !== null);
    // It arrives just before the review, which can't have seen a run for it.
    await deliver(grant, source.id, [deployEvent("d-2", 0)]);
    expect(await reviewed(grant, task.id)).toMatchObject({ status: "paused", state: "paused" });
    expect(await dispatchDue(grant, task.id)).toBe(0);
    expect(await inbox(task.id)).toEqual(
      Array.from({ length: 2 }, () => ({ status: "held", retry_at: null })),
    );
    await setModel(task.id, null);
    await updateScheduledTask(client.db, grant.workspaceId!, task.id, { status: "active" });
    expect(await dispatchDue(grant, task.id)).toBe(1);
    // The older one is still just within its 24 hours, so turning it on runs both.
    expect((await inbox(task.id)).map((row) => row.status)).toEqual(["batched", "batched"]);
  }, 300_000);

  test.each(["before the worker looks", "while the start keeps failing", "by a person"])(
    "an event already handed to a worker when the automation is paused %s",
    async (pause) => {
      const grant = await workspace();
      const { source, task } = await deployWatcher(grant);
      await setModel(task.id, "openai/retired-scheduled-model");
      await deliver(grant, source.id, [deployEvent("d-1", 1)]);
      do await dispatchDue(grant, task.id);
      while ((await passUntilRetry(task.id)) !== null);
      await deliver(grant, source.id, [deployEvent("d-2", 0)]);
      const { start } = await claimEventTriggerDispatch(client.db, grant.workspaceId!, task.id);
      await markEventOccurrenceStarted(client.db, grant.workspaceId!, start[0]!.id);
      if (pause === "by a person")
        await updateScheduledTask(client.db, grant.workspaceId!, task.id, { status: "paused" });
      else expect(await reviewed(grant, task.id)).toMatchObject({ status: "paused" });
      const input = {
        workspaceId: grant.workspaceId!,
        taskId: task.id,
        triggerType: "event" as const,
        producerKey: eventOccurrenceProducerKey(start[0]!.id),
      };
      if (pause === "while the start keeps failing")
        await activities().recordScheduledTaskDispatchFailure(input);
      else expect((await activities().dispatchScheduledTaskRun(input)).action).toBe("blocked");
      const statuses = async () => (await inbox(task.id)).map((row) => row.status).sort();
      expect(await statuses()).toEqual(
        pause === "by a person" ? ["batched", "held"] : ["held", "held"],
      );
      if (pause === "by a person") return;
      await setModel(task.id, null);
      await updateScheduledTask(client.db, grant.workspaceId!, task.id, { status: "active" });
      expect(await dispatchDue(grant, task.id)).toBe(1);
      expect(await dispatchDue(grant, task.id)).toBe(0);
      // Delivered late, the attempt that gave its event back starts nothing.
      expect((await activities().dispatchScheduledTaskRun(input)).action).toBe("blocked");
      const runs = await listScheduledTaskRuns(client.db, grant.workspaceId!, task.id, 10);
      expect(runs.filter((run) => run.status === "dispatched")).toHaveLength(1);
    },
    300_000,
  );

  test("once its chat is resumed, a waiting event runs there", async () => {
    const grant = await workspace();
    const chat = await keptChat(grant);
    const { source, task } = await deployWatcher(grant, chat.id);
    await chat.control("pause");
    await deliver(grant, source.id, [deployEvent("d-1", 1)]);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      expect(await dispatchDue(grant, task.id)).toBe(1);
      await passUntilRetry(task.id);
    }
    await chat.control("resume");
    expect(await dispatchDue(grant, task.id)).toBe(1);
    const runs = await listScheduledTaskRuns(client.db, grant.workspaceId!, task.id, 10);
    expect(runs.map((run) => run.status)).toEqual(["dispatched", "skipped"]);
    expect(await inbox(task.id)).toEqual([{ status: "batched", retry_at: null }]);
  }, 120_000);
});
