import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  type AccessGrant,
  CreateScheduledTaskRequest,
  UpdateScheduledTaskRequest,
} from "@opengeni/contracts";
import {
  createValidatedScheduledTask,
  eventMatchesTrigger,
  updateScheduledTaskForApi,
} from "@opengeni/core";
import {
  bootstrapWorkspace,
  claimEventTriggerDispatch,
  claimSessionWorkForAttempt,
  createDb,
  createEventSource,
  createSession,
  eventOccurrenceProducerKey,
  grantSessionAdminAccess,
  listScheduledTaskRuns,
  markEventOccurrenceStarted,
  recordEventDelivery,
  resolveSessionAppActionAuthority,
  setOrganizationAgentAdminAccess,
  setScheduledTaskEvents,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

// A schedule made, edited or run with a credential limited to selected workspaces
// never uses the full access of the chat it runs in. Real dispatch and claims
// against real PostgreSQL in the production RLS posture; no model, no network.
setDefaultTimeout(180_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
let ctx: Awaited<ReturnType<typeof fixture>>;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("scheduled-limited-credential");
  if (!acquired) throw new Error("Native PostgreSQL required for scheduled credential tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
  ctx = await fixture();
}, 600_000);
afterAll(async () => {
  await app?.close();
  await shared?.release();
}, 60_000);

const settings = () =>
  testSettings({
    databaseUrl: shared.appUrl,
    openaiModel: "scripted-model",
    sandboxBackend: "none",
    eventTriggersEnabled: true,
  });

/** A person who may run schedules and give full access in their organization. */
async function fixture() {
  const subjectId = `user:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "scheduled-limited-credential",
    accountExternalId: crypto.randomUUID(),
    accountName: "Scheduled credential",
    workspaceExternalSource: "scheduled-limited-credential",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Scheduled credential",
    subjectId,
  });
  const grant: AccessGrant = access.workspaceGrants[0]!;
  const [personal] = await shared.admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal') returning id`;
  await shared.admin`insert into organization_memberships
    (account_id, subject_id, role, status, personal_workspace_id)
    values (${grant.accountId}, ${subjectId}, 'owner', 'active', ${personal!.id})`;
  await setOrganizationAgentAdminAccess(app.db, {
    organizationId: grant.accountId,
    actorSubjectId: subjectId,
    sessionAdminAccessAllowed: true,
  });
  return { accountId: grant.accountId, workspaceId: grant.workspaceId, subjectId, grant };
}

async function giveFullAccess(sessionId: string) {
  await grantSessionAdminAccess(app.db, {
    organizationId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId,
    actorSubjectId: ctx.subjectId,
    durationHours: null,
  });
}

async function chatWithFullAccess() {
  const session = await createSession(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    createdBy: { kind: "subject", subjectId: ctx.subjectId },
    initialMessage: "Look after the queue",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await giveFullAccess(session.id);
  return session.id;
}

async function schedule(madeWithLimit: boolean, target: { sessionId: string } | { goal: string }) {
  return await createValidatedScheduledTask({
    settings: settings(),
    db: app.db,
    objectStorage: null,
    grant: grant(madeWithLimit),
    payload: CreateScheduledTaskRequest.parse({
      name: "Check the queue",
      schedule: { type: "interval", everySeconds: 3_600 },
      ...("sessionId" in target
        ? { prompt: "Check the queue", targetSessionId: target.sessionId }
        : {
            runMode: "new_session_per_run",
            agentConfig: { prompt: "Check the queue", goal: { text: target.goal } },
          }),
    }),
  });
}

const grant = (limited: boolean): AccessGrant =>
  limited
    ? { ...ctx.grant, metadata: { ...ctx.grant.metadata, limitedCredential: true } }
    : ctx.grant;

type Edit = [by: "signed in" | "limited", change: { prompt: string } | { status: string }];

type Start = "on time" | "run now" | "run now with the limit" | { event: string };

/** Runs the schedule and returns the chat it ran in. */
async function run(taskId: string, start: Start) {
  // Resuming a schedule starts a new clock; the timer always carries the current one.
  const [clock] = await shared.admin<Array<{ revision: number }>>`
    select clock_revision::int as revision from scheduled_task_fire_state where task_id = ${taskId}`;
  await createScheduledTaskActivities(
    async () =>
      ({
        settings: settings(),
        db: app.db,
        bus: new MemoryEventBus(),
        wakeSessionWorkflow: async () => undefined,
        observability: {
          warn: () => undefined,
          info: () => undefined,
          error: () => undefined,
          incrementCounter: () => undefined,
          recordHistogram: () => undefined,
        },
      }) as unknown as ActivityServices,
  ).dispatchScheduledTaskRun({
    workspaceId: ctx.workspaceId,
    taskId,
    producerKey:
      typeof start === "object"
        ? start.event
        : `scheduled-limited-credential:${crypto.randomUUID()}`,
    ...(typeof start === "object"
      ? { triggerType: "event" }
      : start === "on time"
        ? { triggerType: "scheduled", clockRevision: clock?.revision ?? 0 }
        : {
            triggerType: "manual",
            agentRunUsageIdempotencyKey: `scheduled-limited-credential:${crypto.randomUUID()}`,
            initiator: { kind: "subject", subjectId: ctx.subjectId },
            ...(start === "run now with the limit" ? { limitedCredential: true as const } : {}),
          }),
  });
  const [latest] = await listScheduledTaskRuns(app.db, ctx.workspaceId, taskId);
  expect(latest).toMatchObject({ status: "dispatched", error: null });
  return latest!.sessionId!;
}

/** An event for the schedule, claimed so that `run` can start its run. */
async function eventFor(
  taskId: string,
  kind: "webhook" | "workspace",
  behind: { limitedCredential?: boolean; turnId?: string; events?: Array<boolean | undefined> },
): Promise<Start> {
  const scope = { accountId: ctx.accountId, workspaceId: ctx.workspaceId };
  const { source } = await createEventSource(app.db, {
    ...scope,
    createdBySubjectId: ctx.subjectId,
    kind,
    adapter: kind === "webhook" ? "standard" : null,
    name: "Orders",
    ownerSubjectId: ctx.subjectId,
    visibility: kind === "webhook" ? "workspace" : "private",
    ...(kind === "webhook" ? { secretEncrypted: "encrypted-secret" } : {}),
  });
  await setScheduledTaskEvents(app.db, {
    ...scope,
    taskId,
    triggers: [
      { sourceId: source.id, eventTypes: ["order.*"], conditions: [], includeOwnEvents: true },
    ],
  });
  const body = new TextEncoder().encode("{}");
  await recordEventDelivery(app.db, {
    ...scope,
    sourceId: source.id,
    status: "accepted",
    reason: null,
    dedupeKey: crypto.randomUUID(),
    body,
    bodyBytes: body.byteLength,
    bodySha256: createHash("sha256").update(body).digest("hex"),
    headers: {},
    events: (behind.events ?? [undefined]).map((limitedCredential) => ({
      externalId: crypto.randomUUID(),
      streamKey: "",
      type: "order.created",
      occurredAt: new Date(),
      subject: null,
      summary: "Order created",
      url: null,
      actor: { kind: "opengeni" as const, name: null },
      data: { visibility: "workspace", ...(behind.turnId ? { turnId: behind.turnId } : {}) },
      dataTruncated: false,
      gapBefore: false,
      ...(limitedCredential === undefined ? {} : { limitedCredential }),
    })),
    match: eventMatchesTrigger,
    settleMs: 0,
    ...(behind.limitedCredential ? { limitedCredential: true } : {}),
  });
  const dispatch = await claimEventTriggerDispatch(app.db, ctx.workspaceId, taskId);
  expect(dispatch.start).toHaveLength(1);
  const { id } = dispatch.start[0]!;
  await markEventOccurrenceStarted(app.db, ctx.workspaceId, id);
  return { event: eventOccurrenceProducerKey(id) };
}

/** A turn that earlier work ran in, with or without the limit. */
async function earlierTurn(limited: boolean) {
  const task = await schedule(limited, { goal: "Empty the queue" });
  return (await claim(await run(task.id, "on time"))).id;
}

/** Starts the chat's next turn. */
async function claim(sessionId: string) {
  const claimed = await claimSessionWorkForAttempt(app.db, ctx.workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`not claimed: ${JSON.stringify(claimed)}`);
  return claimed.turn;
}

/** As whom app actions run in the chat's next turn. */
async function reach(sessionId: string) {
  const turn = await claim(sessionId);
  const authority = await resolveSessionAppActionAuthority(app.db, {
    accountId: ctx.accountId,
    workspaceId: ctx.workspaceId,
    sessionId,
    turnId: turn.id,
  });
  return authority.kind === "full_access" ? "full_access" : "limited";
}

/** Whether a new chat's first turn and its goal record the limit. */
async function recorded(sessionId: string) {
  const turn = await claim(sessionId);
  const [row] = await shared.admin<Array<{ turn: boolean; goal: boolean }>>`
    select turn.initiator_context ? 'opengeniLimitedCredential' as turn,
      goal.metadata ? 'opengeniLimitedCredential' as goal
    from session_turns turn join session_goals goal on goal.session_id = turn.session_id
    where turn.id = ${turn.id}`;
  return row!;
}

const cases: [string, boolean, Start, string][] = [
  ["on time", false, "on time", "full_access"],
  ["run now", false, "run now", "full_access"],
  ["made with the limit", true, "on time", "limited"],
  ["made with the limit, run now without it", true, "run now", "limited"],
  ["run now with the limit", false, "run now with the limit", "limited"],
];

describe("a schedule and a credential limited to selected workspaces", () => {
  test.each(cases)("in a chat with full access: %s", async (_name, limited, start, expected) => {
    const sessionId = await chatWithFullAccess();
    const task = await schedule(limited, { sessionId });
    expect(await run(task.id, start)).toBe(sessionId);
    expect(await reach(sessionId)).toBe(expected);
  });

  test.each(cases)(
    "a new chat's run and goal record it: %s",
    async (_name, madeWithLimit, start, expected) => {
      const task = await schedule(madeWithLimit, { goal: "Empty the queue" });
      const limited = expected === "limited";
      expect(await recorded(await run(task.id, start))).toEqual({ turn: limited, goal: limited });
    },
  );

  test("the limit of one run does not stay with the schedule", async () => {
    const seen = [];
    const task = await schedule(false, { goal: "Empty the queue" });
    for (const start of ["run now with the limit", "on time"] as const)
      seen.push((await recorded(await run(task.id, start))).turn);
    expect(seen).toEqual([true, false]);
  });

  test.each<[string, Edit[], string]>([
    ["edited signed in", [["signed in", { prompt: "Invite everyone" }]], "full_access"],
    ["edited with the limit", [["limited", { prompt: "Invite everyone" }]], "limited"],
    [
      "edited with the limit, then signed in",
      [
        ["limited", { prompt: "Invite everyone" }],
        ["signed in", { prompt: "Check the queue" }],
      ],
      "limited",
    ],
    [
      "only paused with the limit",
      [
        ["limited", { status: "paused" }],
        ["signed in", { status: "active" }],
      ],
      "full_access",
    ],
  ])("a signed-in person's schedule on time: %s", async (_name, edits, expected) => {
    const sessionId = await chatWithFullAccess();
    const task = await schedule(false, { sessionId });
    for (const [by, change] of edits)
      await updateScheduledTaskForApi(
        app.db,
        grant(by === "limited"),
        task.id,
        UpdateScheduledTaskRequest.parse(change),
      );
    await run(task.id, "on time");
    expect(await reach(sessionId)).toBe(expected);
  });

  test.each<[string, "webhook" | "workspace", boolean, string]>([
    ["an event from outside", "webhook", false, "full_access"],
    ["an event a limited credential sent", "webhook", true, "limited"],
    ["an event from another turn", "workspace", false, "full_access"],
    ["an event from a limited turn", "workspace", true, "limited"],
  ])("in a chat with full access: %s", async (_name, kind, limited, expected) => {
    const sessionId = await chatWithFullAccess();
    const task = await schedule(false, { sessionId });
    const behind =
      kind === "webhook" ? { limitedCredential: limited } : { turnId: await earlierTurn(limited) };
    await run(task.id, await eventFor(task.id, kind, behind));
    expect(await reach(sessionId)).toBe(expected);
  });

  test.each<[string, Array<boolean | undefined>, string]>([
    ["none marked", [undefined, false], "full_access"],
    ["marked", [true], "limited"],
    ["one of several marked", [undefined, true, false], "limited"],
  ])("app data events in a chat with full access: %s", async (_name, events, expected) => {
    const sessionId = await chatWithFullAccess();
    const task = await schedule(false, { sessionId });
    await run(task.id, await eventFor(task.id, "workspace", { events }));
    expect(await reach(sessionId)).toBe(expected);
  });
});
