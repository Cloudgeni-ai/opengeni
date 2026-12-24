import { ownPrivateSubject } from "../src/private-subject";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import type postgres from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  DEFAULT_FIRST_PARTY_MCP_TOOLS,
  webhookFormatOfPreset,
  type ScheduledTask,
} from "@opengeni/contracts";
import {
  appendSessionEvents,
  BODY_HASH_DEDUPE_WINDOW_MS,
  bootstrapWorkspace,
  claimEventTriggerDispatch,
  createAgent,
  createDb,
  createEventSource,
  createRecording,
  createScheduledTask,
  createScheduledTaskRun,
  createSession,
  createWorkspace,
  deleteEventSource,
  eventOccurrenceProducerKey,
  eventProducerOwnerOnly,
  eventSummariesForReader,
  findAppEventSource,
  getEventOccurrenceForRun,
  getEventRunOccurrence,
  getEventSource,
  getNestedAgentDepthDeploymentPolicy,
  getScheduledTask,
  getScheduledTaskEvents,
  getScheduledTaskRunEventOccurrences,
  githubInstallationRouteKey,
  grantWorkspaceAccess,
  listDueEventTriggerTasks,
  listEventDeliveries,
  listEventSources,
  listGitHubEventRoutes,
  listInboundEvents,
  listWorkspaceActivityEventsForSource,
  listWorkspaceRecordingEventsForSource,
  markEventOccurrenceStarted,
  markScheduledTaskRunFailedIfQueued,
  recordScheduledTaskAdmissionRefusal,
  pruneEventIntake,
  recordEventDelivery,
  recordEventDeliveryInTransaction,
  recordEventOccurrenceStartFailure,
  rearmScheduledTaskEvents,
  resolveEventIngressRoute,
  retireExhaustedScheduledTask,
  reviewScheduledTaskBlockers,
  deleteScheduledTask,
  getScheduledTaskRevisionAuthority,
  setScheduledTaskEvents,
  updateEventSource,
  updateRecording,
  updateScheduledTask,
  withWorkspaceRls,
  type DbClient,
  type EventTriggerMatcher,
  type StoredEventInput,
} from "../src";
import { enqueueSessionTurnForTest } from "../src/session-turn-fixtures";
import { rawRows } from "../src/database";
import { migrate } from "../src/migrate";
import { bindGitHubInstallationRepositories } from "./helpers/workspace-rows";

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("event-triggers-postgres");
  if (!shared) throw new Error("Real PostgreSQL is required");
  await migrate(shared.adminUrl);
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

// A minimal stand-in for core matching: exact types plus `*`.
const match: EventTriggerMatcher = (candidate, trigger) =>
  (candidate.actor.kind !== "opengeni" || trigger.includeOwnEvents) &&
  trigger.eventTypes.some((pattern) => pattern === "*" || pattern === candidate.type);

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

/** An automation; `owner` makes it a person's (runs then need that person's authority). */
async function task(
  space: Space,
  options: {
    owner?: string;
    schedule?: unknown;
    agentId?: string;
    runMode?: "new_session_per_run" | "reusable_session";
  } = {},
) {
  return createScheduledTask(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    ...(options.owner ? { ownerSubjectId: options.owner } : {}),
    name: "When something happens",
    status: "active",
    schedule: options.schedule ?? { type: "manual" },
    temporalScheduleId: `schedule-${crypto.randomUUID()}`,
    runMode: options.runMode ?? "new_session_per_run",
    overlapPolicy: "buffer_one",
    agentConfig: {
      prompt: "Look at what happened",
      resources: [],
      tools: [],
      metadata: {},
      ...(options.agentId ? { agentId: options.agentId } : {}),
    },
    metadata: {},
    createdBy: options.owner
      ? { kind: "subject", subjectId: options.owner }
      : { kind: "service", subjectId: "scheduler" },
  } as Parameters<typeof createScheduledTask>[1]);
}

async function webhookSource(space: Space, visibility: "private" | "workspace" = "workspace") {
  const { source } = await createEventSource(client.db, {
    accountId: space.accountId,
    workspaceId: space.workspaceId,
    createdBySubjectId: space.subjectId,
    kind: "webhook",
    adapter: "standard",
    name: "Deploys",
    ownerSubjectId: space.subjectId,
    visibility,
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

async function settings(space: Space, taskId: string) {
  const [row] = await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
    rawRows<{
      dispatch_due_at: Date | null;
      throttled_since: Date | null;
      throttle_notified: boolean;
      completed_at: Date | null;
    }>(
      scoped,
      sql`select dispatch_due_at, throttled_since, throttle_notified, completed_at
        from scheduled_task_event_settings where task_id = ${taskId}`,
    ),
  );
  return row;
}

/** Due again only by the claim's start deadline: a minute, unless its runs start. */
async function expectStartDeadline(space: Space, taskId: string) {
  const due = (await settings(space, taskId))?.dispatch_due_at;
  expect(due).toBeTruthy();
  const inMs = new Date(due!).getTime() - Date.now();
  expect(inMs).toBeGreaterThan(50_000);
  expect(inMs).toBeLessThanOrEqual(61_000);
}

async function makeDue(space: Space, taskId: string) {
  await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
    scoped.execute(
      sql`update scheduled_task_event_settings set dispatch_due_at = now() where task_id = ${taskId}`,
    ),
  );
}

async function inboxStatuses(space: Space, taskId: string) {
  return (
    await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      rawRows<{ status: string }>(
        scoped,
        sql`select status from scheduled_task_event_inbox where task_id = ${taskId} order by occurred_at, id`,
      ),
    )
  ).map((row) => row.status);
}

async function run(value: ScheduledTask, triggerType: "scheduled" | "event", producerKey: string) {
  const depth = await getNestedAgentDepthDeploymentPolicy(client.db);
  // A person's automation runs with the authority its owner saved it with.
  const causalHumanAuthority = value.ownerSubjectId
    ? await getScheduledTaskRevisionAuthority(client.db, {
        accountId: value.accountId,
        workspaceId: value.workspaceId,
        taskId: value.id,
        taskAuthorityRevision: value.authorityRevision,
      })
    : null;
  const runId = crypto.randomUUID();
  return createScheduledTaskRun(client.db, {
    runId,
    workspaceId: value.workspaceId,
    taskId: value.id,
    taskAuthorityRevision: value.authorityRevision,
    taskExecutionDigest: value.executionDigest,
    triggerType,
    producerKey,
    acceptedExecutionSnapshot: {
      version: 1,
      task: value,
      resolvedModel: "scripted-model",
      resolvedReasoningEffort: "medium",
      resolvedLatencyMode: "standard",
      resolvedSandboxBackend: "none",
      resolvedSandboxOs: "linux",
      resolvedTools: [],
      resolvedFirstPartyMcpTools: [...DEFAULT_FIRST_PARTY_MCP_TOOLS],
      resolvedFirstPartyMcpPermissions: [...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS],
      resolvedVariableSet: null,
      resolvedRig: null,
      resolvedSlackBotConnection: null,
      targetSessionExecution: null,
      generatedSessionBinding: {
        createIdempotencyKey: `scheduled-task-run:${runId}`,
        effectiveMaxNestedAgentDepth: depth.maxNestedAgentDepth,
        nestedAgentDepthPolicySource: depth.policySource,
        codexCompactionMode: "portable",
      },
      personalConnectionDelegations: [],
      personalResourceAuthoritySubjectId: null,
      causalHumanSubjectId: causalHumanAuthority?.subjectId ?? null,
      causalHumanAuthority,
      xaiProviderAccountAuthoritySnapshot: { version: 1, scope: "workspace" },
      claudeProviderAccountAuthoritySnapshot: { version: 1, scope: "workspace" },
      claudeAuthoritySubjectId: null,
      xaiAuthoritySubjectId: null,
      connectionAuthoritySubjectId: null,
      triggerInitiator: { kind: "service", subjectId: "scheduler" },
      agentRunUsageIdempotencyKey: null,
      incidentPreflightRequired: false,
      alertOccurrenceLabels: null,
    },
  } as Parameters<typeof createScheduledTaskRun>[1]);
}

const everything = { eventTypes: ["*"], conditions: [], includeOwnEvents: false };

describe("event sources", () => {
  test("webhook sources get a routed URL; app sources are one per identity", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    expect(source.routeId).toBeTruthy();
    expect(await resolveEventIngressRoute(client.db, source.routeId!)).toEqual({
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      sourceId: source.id,
      kind: "webhook",
    });
    const github = {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      createdBySubjectId: space.subjectId,
      kind: "github" as const,
      name: "GitHub",
      ownerSubjectId: null,
      visibility: "workspace" as const,
      externalKey: "installation:42",
    };
    const first = await createEventSource(client.db, github);
    const second = await createEventSource(client.db, github);
    expect(first.created).toBe(true);
    expect(second).toEqual({ source: first.source, created: false });
  });

  test("a custom webhook keeps its format and waits, blocked, for its secret", async () => {
    const space = await workspace();
    const format = {
      preset: "tailscale",
      signature: {
        scheme: "timestamped_hmac_sha256" as const,
        header: "Tailscale-Webhook-Signature",
        toleranceSeconds: 300,
      },
      batch: {},
      type: { path: "type" },
      occurredAt: "timestamp",
      summary: "message",
    };
    const { source } = await createEventSource(client.db, {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      createdBySubjectId: space.subjectId,
      kind: "webhook",
      adapter: "custom",
      format,
      name: "Tailnet",
      ownerSubjectId: space.subjectId,
      visibility: "private",
      status: "blocked",
      statusReason: { code: "awaiting_secret", text: "Paste the signing secret" },
    });
    expect(source).toMatchObject({ adapter: "custom", status: "blocked", format });
    expect(source.routeId).toBeTruthy();
    // An active custom source needs its secret.
    await expect(
      createEventSource(client.db, {
        accountId: space.accountId,
        workspaceId: space.workspaceId,
        createdBySubjectId: space.subjectId,
        kind: "webhook",
        adapter: "custom",
        format,
        name: "Tailnet",
        ownerSubjectId: space.subjectId,
        visibility: "private",
      }),
    ).rejects.toThrow();
    // A custom source needs a format, and only a custom source has one.
    await expect(
      createEventSource(client.db, {
        accountId: space.accountId,
        workspaceId: space.workspaceId,
        createdBySubjectId: space.subjectId,
        kind: "webhook",
        adapter: "custom",
        name: "No format",
        ownerSubjectId: space.subjectId,
        visibility: "private",
        status: "blocked",
        statusReason: { code: "awaiting_secret", text: "Paste the signing secret" },
      }),
    ).rejects.toThrow();
    await expect(
      createEventSource(client.db, {
        accountId: space.accountId,
        workspaceId: space.workspaceId,
        createdBySubjectId: space.subjectId,
        kind: "webhook",
        adapter: "linear",
        format,
        name: "Linear with a format",
        ownerSubjectId: space.subjectId,
        visibility: "private",
        status: "blocked",
        statusReason: { code: "awaiting_secret", text: "Paste the signing secret" },
      }),
    ).rejects.toThrow();
  });

  test("a Linear or Sentry source stored before presets reads as a custom webhook with that preset", async () => {
    const space = await workspace();
    const legacy = async (adapter: "linear" | "sentry") =>
      (
        await createEventSource(client.db, {
          accountId: space.accountId,
          workspaceId: space.workspaceId,
          createdBySubjectId: space.subjectId,
          kind: "webhook",
          adapter,
          name: adapter,
          ownerSubjectId: space.subjectId,
          visibility: "private",
          status: "blocked",
          statusReason: { code: "awaiting_secret", text: "Paste the signing secret" },
        })
      ).source;
    const linear = await legacy("linear");
    const sentry = await legacy("sentry");
    const reformatted = await legacy("linear");
    const stored = async (id: string) => {
      const [row] = await shared!.admin<{ adapter: string; webhook_format: unknown }[]>`
        select adapter, webhook_format from event_sources where id = ${id}`;
      return row!;
    };
    expect(await stored(linear.id)).toEqual({ adapter: "linear", webhook_format: null });

    // Every reader sees the preset's format; a later release rewrites the row.
    for (const [source, preset] of [
      [linear, "linear"],
      [sentry, "sentry"],
    ] as const) {
      expect(source).toMatchObject({ adapter: "custom", format: webhookFormatOfPreset(preset) });
      expect(await getEventSource(client.db, space.workspaceId, source.id)).toMatchObject({
        adapter: "custom",
        format: webhookFormatOfPreset(preset),
      });
    }
    // Writing a format stores the source as custom.
    const format = { ...webhookFormatOfPreset("linear"), summary: "data.title" };
    expect(
      await updateEventSource(client.db, space.workspaceId, reformatted.id, { format }),
    ).toMatchObject({ adapter: "custom", format });
    expect(await stored(reformatted.id)).toEqual({ adapter: "custom", webhook_format: format });
  });

  test("the route table keeps no provider identity", async () => {
    const space = await workspace();
    const routeSecret = new Uint8Array(32).fill(7);
    const installationId = 424_242;
    await bindGitHubInstallationRepositories(client.db, {
      ...space,
      installationId,
      linkedBySubjectId: space.subjectId,
      repositoryIds: [1],
      eventRouteSecret: routeSecret,
    });
    const app = {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      createdBySubjectId: space.subjectId,
      name: "App",
      visibility: "workspace" as const,
    };
    const { source: github } = await createEventSource(client.db, {
      ...app,
      kind: "github",
      ownerSubjectId: null,
      externalKey: "github",
      routeSecret,
    });
    const { source: slack } = await createEventSource(client.db, {
      ...app,
      kind: "slack",
      ownerSubjectId: null,
      externalKey: "team:T0001",
    });
    const { source: gmail } = await createEventSource(client.db, {
      ...app,
      kind: "gmail",
      ownerSubjectId: space.subjectId,
      externalKey: "email:someone@example.com",
    });
    const routes = await shared!.admin<{ source_id: string; external_key: string | null }[]>`
      SELECT source_id, external_key FROM event_ingress_routes
      WHERE source_id IN (${github.id}, ${slack.id}, ${gmail.id})`;
    // GitHub keeps one keyed route per installation; Slack and Gmail need none.
    expect([...routes]).toEqual([
      {
        source_id: github.id,
        external_key: githubInstallationRouteKey(routeSecret, installationId),
      },
    ]);
    expect(routes[0]!.external_key).not.toContain(String(installationId));
    expect(await listGitHubEventRoutes(client.db, routeSecret, installationId)).toEqual([
      { accountId: space.accountId, workspaceId: space.workspaceId, sourceId: github.id },
    ]);
    expect(
      await listGitHubEventRoutes(client.db, new Uint8Array(32).fill(8), installationId),
    ).toEqual([]);
    expect(await findAppEventSource(client.db, space.workspaceId, "slack", "team:T0001")).toEqual(
      expect.objectContaining({ id: slack.id }),
    );
    expect(
      await findAppEventSource(client.db, space.workspaceId, "slack", "team:T0002"),
    ).toBeNull();
  });

  test("people see shared sources, app sources and their own private ones", async () => {
    const space = await workspace();
    const mine = await webhookSource(space, "private");
    const workspaceWide = await webhookSource(space);
    const visible = await listEventSources(client.db, space.workspaceId, space.subjectId);
    expect(visible.map((source) => source.id).sort()).toEqual([mine.id, workspaceWide.id].sort());
    const others = await listEventSources(client.db, space.workspaceId, "someone-else");
    expect(others.map((source) => source.id)).toEqual([workspaceWide.id]);
  });

  test("a source automations use is kept and names them", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const automation = await task(space);
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
    });
    expect(await deleteEventSource(client.db, space.workspaceId, source.id)).toEqual({
      kind: "in_use",
      taskIds: [automation.id],
    });
    await setScheduledTaskEvents(client.db, { ...space, taskId: automation.id, triggers: [] });
    expect(await deleteEventSource(client.db, space.workspaceId, source.id)).toEqual({
      kind: "deleted",
    });
    expect(await deleteEventSource(client.db, space.workspaceId, source.id)).toEqual({
      kind: "missing",
    });
  });
});

describe("deliveries and matching", () => {
  test("a repeated delivery is counted, not stored again; repeated event ids are skipped", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const once = () => [event("deploy.finished", { externalId: "evt-1" })];
    const first = await deliver(space, source.id, once(), "key-1");
    expect(first.duplicate).toBe(false);
    expect(first.eventIds).toHaveLength(1);
    const repeat = await deliver(space, source.id, once(), "key-1");
    expect(repeat.duplicate).toBe(true);
    expect(repeat.delivery.id).toBe(first.delivery.id);
    expect(repeat.delivery.duplicateCount).toBe(1);
    const redelivered = await deliver(space, source.id, once(), "key-2");
    expect(redelivered.duplicate).toBe(false);
    expect(redelivered.eventIds).toEqual([]);
    const page = await listEventDeliveries(client.db, space.workspaceId, source.id, { limit: 1 });
    expect(page.deliveries).toHaveLength(1);
    expect(page.nextCursor).toBeTruthy();
    const next = await listEventDeliveries(client.db, space.workspaceId, source.id, {
      limit: 5,
      cursor: page.nextCursor,
    });
    expect(next.deliveries.map((delivery) => delivery.id)).toEqual([first.delivery.id]);
    expect(next.deliveries[0]?.eventIds).toEqual(first.eventIds);
    expect(next.deliveries[0]?.bodyRetained).toBe(true);
    const events = await listInboundEvents(client.db, space.workspaceId, {
      sourceIds: [source.id],
      limit: 10,
    });
    expect(events.events.map((entry) => entry.id)).toEqual(first.eventIds);
  });

  test("a test event or replay an API caller starts makes the automations it fires API use", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const fired = await task(space);
    const quiet = await task(space);
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: fired.id,
      triggers: [{ sourceId: source.id, ...everything, eventTypes: ["deploy.finished"] }],
    });
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: quiet.id,
      triggers: [{ sourceId: source.id, ...everything, eventTypes: ["deploy.started"] }],
    });
    const origins = async () =>
      withWorkspaceRls(client.db, space.workspaceId, async (scoped) =>
        Object.fromEntries(
          (
            await rawRows<{ id: string; billing_origin: string | null }>(
              scoped,
              sql`select id, billing_origin from scheduled_tasks
                where workspace_id = ${space.workspaceId}::uuid
                  and id in (${fired.id}::uuid, ${quiet.id}::uuid)`,
            )
          ).map((row) => [row.id, row.billing_origin]),
        ),
      );
    const send = (billingOrigin?: "app" | "api") =>
      recordEventDelivery(client.db, {
        accountId: space.accountId,
        workspaceId: space.workspaceId,
        sourceId: source.id,
        status: "accepted",
        reason: "Test event sent from Opengeni",
        dedupeKey: `test:${crypto.randomUUID()}`,
        body: null,
        bodyBytes: 2,
        bodySha256: createHash("sha256").update("{}").digest("hex"),
        headers: {},
        events: [event("deploy.finished")],
        match,
        settleMs: 0,
        ...(billingOrigin ? { billingOrigin } : {}),
      });
    // An inbound delivery, or a person's test, leaves who set it up paying.
    expect((await send()).matchedTaskIds).toEqual([fired.id]);
    expect((await send("app")).matchedTaskIds).toEqual([fired.id]);
    expect(await origins()).toEqual({ [fired.id]: null, [quiet.id]: null });
    // An API caller's: only the automation it fired becomes API use.
    expect((await send("api")).matchedTaskIds).toEqual([fired.id]);
    expect(await origins()).toEqual({ [fired.id]: "api", [quiet.id]: null });
  });

  test("a source remembers an API caller held its secret, with the secret, and never forgets", async () => {
    const space = await workspace();
    const stored = async (sourceId: string) =>
      (await getEventSource(client.db, space.workspaceId, sourceId))?.secretBillingOrigin;
    // A person's source: nobody outside the app holds its secret.
    const source = await webhookSource(space);
    expect(source.secretBillingOrigin).toBeNull();
    expect(await stored(source.id)).toBeNull();
    // A person's new secret leaves it so.
    await updateEventSource(client.db, space.workspaceId, source.id, {
      secretEncrypted: "person-secret",
    });
    expect(await stored(source.id)).toBeNull();
    // An API caller's new secret marks it in the same write.
    const marked = await updateEventSource(client.db, space.workspaceId, source.id, {
      secretEncrypted: "api-secret",
      secretBillingOrigin: "api",
    });
    expect(marked).toMatchObject({ secretEncrypted: "api-secret", secretBillingOrigin: "api" });
    // A later person's secret or any other change never turns it back.
    await updateEventSource(client.db, space.workspaceId, source.id, {
      secretEncrypted: "person-again",
      name: "Renamed",
      status: "active",
    });
    expect(await stored(source.id)).toBe("api");
    // A source created by an API caller with its secret starts marked.
    const { source: created } = await createEventSource(client.db, {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      createdBySubjectId: space.subjectId,
      kind: "webhook",
      adapter: "standard",
      name: "Product deploys",
      ownerSubjectId: space.subjectId,
      visibility: "workspace",
      secretEncrypted: "generated",
      secretBillingOrigin: "api",
    });
    expect(created.secretBillingOrigin).toBe("api");
    expect(await stored(created.id)).toBe("api");
    // Only the two origins are stored.
    await expect(
      withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
        scoped.execute(
          sql`update event_sources set secret_billing_origin = 'plan' where id = ${source.id}::uuid`,
        ),
      ),
    ).rejects.toThrow();
  });

  test("matching queues events for active automations whose owner can see the source", async () => {
    const space = await workspace();
    const source = await webhookSource(space, "private");
    const automation = await task(space, { owner: space.subjectId });
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [
        { sourceId: source.id, ...everything, eventTypes: ["deploy.finished"] },
        { sourceId: source.id, ...everything },
      ],
    });
    // Someone else's automation cannot use a private source.
    const other = await task(space);
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: other.id,
      triggers: [{ sourceId: source.id, ...everything }],
    });
    const result = await deliver(space, source.id, [
      event("deploy.finished"),
      event("deploy.started"),
      event("deploy.finished", { actor: { kind: "opengeni", name: "opengeni[bot]" } }),
    ]);
    expect(result.matchedTaskIds).toEqual([automation.id]);
    expect(await inboxStatuses(space, automation.id)).toEqual(["pending", "pending"]);
    expect(await inboxStatuses(space, other.id)).toEqual([]);
    expect(await listDueEventTriggerTasks(client.db, 200)).toContainEqual({
      taskId: automation.id,
      workspaceId: space.workspaceId,
    });
  });

  test("paused automations queue nothing", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const automation = await task(space);
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
    });
    await updateScheduledTask(client.db, space.workspaceId, automation.id, { status: "paused" });
    expect((await deliver(space, source.id, [event("deploy.finished")])).matchedTaskIds).toEqual(
      [],
    );
  });

  test("one delivery starts one run per agent; its other automations record a skipped duplicate", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const reviewer = crypto.randomUUID();
    const helper = crypto.randomUUID();
    const oldest = await task(space, { agentId: reviewer });
    const newer = await task(space, { agentId: reviewer });
    const otherAgent = await task(space, { agentId: helper });
    const noAgent = await task(space);
    for (const automation of [newer, oldest, otherAgent, noAgent]) {
      await setScheduledTaskEvents(client.db, {
        ...space,
        taskId: automation.id,
        triggers: [{ sourceId: source.id, ...everything }],
      });
    }
    const first = await deliver(space, source.id, [event("comment.created")]);
    expect([...first.matchedTaskIds].sort()).toEqual([oldest.id, otherAgent.id, noAgent.id].sort());
    expect(await inboxStatuses(space, oldest.id)).toEqual(["pending"]);
    expect(await inboxStatuses(space, newer.id)).toEqual([]);
    const skipped = await shared!.admin<{ status: string; error: string; trigger_type: string }[]>`
      select status, error, trigger_type from scheduled_task_runs where task_id = ${newer.id}`;
    expect([...skipped]).toEqual([
      { status: "skipped", error: "duplicate_agent_run", trigger_type: "event" },
    ]);
    // The same automation wins every time, and a skipped duplicate is not a blocker.
    const second = await deliver(space, source.id, [event("comment.created")]);
    expect(second.matchedTaskIds).toContain(oldest.id);
    expect(second.matchedTaskIds).not.toContain(newer.id);
    // One skipped run per streak, not one per delivery.
    const [{ count } = { count: 0 }] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count from scheduled_task_runs where task_id = ${newer.id}`;
    expect(count).toBe(1);
    let reviewed: string[] | null = null;
    await reviewScheduledTaskBlockers(client.db, space.workspaceId, newer.id, (review) => {
      reviewed = review.runs.map((entry) => entry.id);
      return { kind: "none", reviewedRunId: null };
    });
    expect(reviewed ?? []).toEqual([]);
    // Pausing the winner lets the other automation of the agent run.
    await updateScheduledTask(client.db, space.workspaceId, oldest.id, { status: "paused" });
    const third = await deliver(space, source.id, [event("comment.created")]);
    expect(third.matchedTaskIds).toContain(newer.id);
  });

  test("an agent's GitHub trigger starts in the agent's repositories unless it names its own", async () => {
    const space = await workspace();
    const { source } = await createEventSource(client.db, {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      createdBySubjectId: space.subjectId,
      kind: "github",
      name: "GitHub",
      ownerSubjectId: null,
      visibility: "workspace",
      externalKey: `installation:${crypto.randomUUID()}`,
    });
    const agent = async (name: string, repositories: unknown[]) =>
      (
        await createAgent(client.db, space, {
          visibility: "workspace",
          ownerSubjectId: null,
          name,
          description: "",
          avatar: null,
          instructions: "",
          firstMessage: "",
          memoryEnabled: false,
          origin: "app",
          sourceSessionId: null,
          createdBySubjectId: space.subjectId,
          maxPerWorkspace: 500,
          repositories,
        })
      ).agent;
    const api = {
      fullName: "acme/api",
      githubRepositoryId: 11,
      githubInstallationId: 7,
      defaultBranch: "main",
    };
    const scanner = await task(space, { agentId: (await agent("Scanner", [api])).id });
    // Narrowed to a repository of its own, saved before agents had any.
    const narrowed = await task(space, { agentId: (await agent("Narrowed", [api])).id });
    const anywhere = await task(space, { agentId: (await agent("Anywhere", [])).id });
    for (const [automation, conditions] of [
      [scanner, []],
      [
        narrowed,
        [{ field: "data.repository.full_name", op: "equals" as const, value: "acme/web" }],
      ],
      [anywhere, []],
    ] as const) {
      await setScheduledTaskEvents(client.db, {
        ...space,
        taskId: automation.id,
        triggers: [{ sourceId: source.id, ...everything, conditions: [...conditions] }],
      });
    }
    const about = (id: number, fullName: string) =>
      event("pull_request.opened", { data: { repository: { id, full_name: fullName } } });
    // The test matcher ignores conditions, so only the agent's repositories hold one back.
    const inWeb = await deliver(space, source.id, [about(12, "acme/web")]);
    expect([...inWeb.matchedTaskIds].sort()).toEqual([narrowed.id, anywhere.id].sort());
    const inApi = await deliver(space, source.id, [about(11, "acme/api")]);
    expect([...inApi.matchedTaskIds].sort()).toEqual([scanner.id, narrowed.id, anywhere.id].sort());
    // An event about no repository is never held back.
    const general = await deliver(space, source.id, [event("installation.created")]);
    expect(general.matchedTaskIds).toContain(scanner.id);
  });

  test("the run-per-agent rule is per event and per owner, and passes over a held-back automation", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const agentId = crypto.randomUUID();
    const onIssues = await task(space, { agentId });
    const onComments = await task(space, { agentId });
    const someoneElse = await task(space, { agentId, owner: space.subjectId });
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: onIssues.id,
      triggers: [{ sourceId: source.id, ...everything, eventTypes: ["issue.opened"] }],
    });
    for (const automation of [onComments, someoneElse]) {
      await setScheduledTaskEvents(client.db, {
        ...space,
        taskId: automation.id,
        triggers: [{ sourceId: source.id, ...everything, eventTypes: ["comment.created"] }],
      });
    }
    // Each event reaches one automation of the agent; none is dropped.
    const both = await deliver(space, source.id, [event("issue.opened"), event("comment.created")]);
    expect([...both.matchedTaskIds].sort()).toEqual(
      [onIssues.id, onComments.id, someoneElse.id].sort(),
    );
    expect(await inboxStatuses(space, onComments.id)).toEqual(["pending"]);
    const receipts = await shared!.admin<{ task_id: string }[]>`
      select task_id from scheduled_task_runs where error = 'duplicate_agent_run'
        and task_id in ${shared!.admin([onIssues.id, onComments.id, someoneElse.id])}`;
    expect([...receipts]).toEqual([]);

    // Both of the agent's workspace automations now take comments: the older
    // one wins, unless the storm guard is holding it back.
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: onIssues.id,
      triggers: [{ sourceId: source.id, ...everything, eventTypes: ["comment.created"] }],
    });
    const comment = await deliver(space, source.id, [event("comment.created")]);
    expect(comment.matchedTaskIds).toContain(onIssues.id);
    expect(comment.matchedTaskIds).not.toContain(onComments.id);
    await shared!.admin`update scheduled_task_event_settings set throttled_since = now()
      where task_id = ${onIssues.id}`;
    const held = await deliver(space, source.id, [event("comment.created")]);
    expect(held.matchedTaskIds).toContain(onComments.id);
    expect(held.matchedTaskIds).not.toContain(onIssues.id);
  });
});

describe("body digests (webhooks without a delivery id)", () => {
  async function age(space: Space, deliveryId: string) {
    await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.execute(
        sql`update event_deliveries set received_at = now() - interval '25 hours'
          where id = ${deliveryId}`,
      ),
    );
  }

  test("the same body is a retry within the window and a new event after it", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const body = new TextEncoder().encode('{"status":"green"}');
    const digest = createHash("sha256").update(body).digest("hex");
    const send = () =>
      recordEventDelivery(client.db, {
        accountId: space.accountId,
        workspaceId: space.workspaceId,
        sourceId: source.id,
        status: "accepted",
        reason: null,
        dedupeKey: `sha256:${digest}`,
        dedupeWindowMs: BODY_HASH_DEDUPE_WINDOW_MS,
        body,
        bodyBytes: body.byteLength,
        bodySha256: digest,
        headers: {},
        events: [event("status")],
        match,
        settleMs: 0,
      });
    const first = await send();
    expect(first.duplicate).toBe(false);
    expect(first.eventIds).toHaveLength(1);
    const retry = await send();
    expect(retry).toMatchObject({ duplicate: true, eventIds: [] });
    expect(retry.delivery.id).toBe(first.delivery.id);
    // A day later the same body is a new event, recorded once more.
    await age(space, first.delivery.id);
    const later = await send();
    expect(later.duplicate).toBe(false);
    expect(later.delivery.id).not.toBe(first.delivery.id);
    expect(later.eventIds).toHaveLength(1);
    expect((await send()).duplicate).toBe(true);
    const listed = await listEventDeliveries(client.db, space.workspaceId, source.id, {
      limit: 10,
    });
    expect(listed.deliveries).toHaveLength(2);
  });

  test("a sender's own delivery id stays the same delivery however late it repeats", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const first = await deliver(space, source.id, [event("a")], "webhook-id:fixed");
    await age(space, first.delivery.id);
    const repeated = await deliver(space, source.id, [event("a")], "webhook-id:fixed");
    expect(repeated.duplicate).toBe(true);
    expect(repeated.delivery.id).toBe(first.delivery.id);
  });
});

describe("dispatch", () => {
  async function armed(space: Space, policy: { maxRunsPerHour?: number; once?: boolean } = {}) {
    const source = await webhookSource(space);
    const automation = await task(space);
    const events = await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
      ...policy,
    });
    return { source, automation, events: events! };
  }

  test("pending events become one occurrence that a run carries", async () => {
    const space = await workspace();
    const { source, automation, events } = await armed(space);
    expect(events).toMatchObject({ maxRunsPerHour: 30, once: false, completedAt: null });
    await deliver(space, source.id, [
      event("b", { occurredAt: new Date(Date.now() - 1_000) }),
      event("a", { occurredAt: new Date(Date.now() - 2_000), gapBefore: true }),
    ]);
    const dispatch = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(dispatch.throttleNotice).toBeNull();
    expect(dispatch.start).toHaveLength(1);
    const occurrenceId = dispatch.start[0]!.id;
    expect(await inboxStatuses(space, automation.id)).toEqual(["batched", "batched"]);
    await expectStartDeadline(space, automation.id);
    // Nothing more to do until another event arrives.
    expect(await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id)).toEqual({
      start: [],
      throttleNotice: null,
      chainLimitNotice: null,
      ownerOnlyNotice: null,
    });
    const occurrence = await getEventOccurrenceForRun(client.db, space.workspaceId, occurrenceId);
    expect(occurrence?.eventCount).toBe(2);
    expect(occurrence?.gapBefore).toBe(true);
    expect(occurrence?.summaries.map((summary) => summary.type)).toEqual(["a", "b"]);
    expect(occurrence?.events.map((entry) => entry.type)).toEqual(["a", "b"]);
    await markEventOccurrenceStarted(client.db, space.workspaceId, occurrenceId);
    const eventRun = await run(automation, "event", eventOccurrenceProducerKey(occurrenceId));
    const carried = await getScheduledTaskRunEventOccurrences(client.db, space.workspaceId, [
      eventRun.id,
    ]);
    expect(carried.get(eventRun.id)?.events.map((summary) => summary.type)).toEqual(["a", "b"]);
    expect(await getEventRunOccurrence(client.db, space.workspaceId, eventRun.id)).toMatchObject({
      taskId: automation.id,
      occurrence: { eventCount: 2, events: [{ type: "a" }, { type: "b" }] },
    });
    const clockRun = await run(automation, "scheduled", `scheduled-${crypto.randomUUID()}`);
    expect(await getEventRunOccurrence(client.db, space.workspaceId, clockRun.id)).toBeNull();
  });

  test("a failed start is retried later", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await deliver(space, source.id, [event("a")]);
    const [occurrence] = (
      await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id)
    ).start;
    await recordEventOccurrenceStartFailure(
      client.db,
      space.workspaceId,
      occurrence!.id,
      "Temporal unavailable",
    );
    const due = (await settings(space, automation.id))?.dispatch_due_at;
    expect(due ? new Date(due).getTime() : 0).toBeGreaterThan(Date.now());
    await makeDue(space, automation.id);
    const retry = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(retry.start).toEqual([{ ...occurrence!, startAttempts: 1 }]);
  });

  test("a dispatcher that dies before starting its claimed run leaves it to the next claim", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await deliver(space, source.id, [event("a")]);
    const claimed = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(claimed.start).toHaveLength(1);
    // The dispatcher crashes here: no start, no recorded failure. A minute later
    // the automation is due again by itself and the same run comes back.
    await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.execute(
        sql`update scheduled_task_event_settings
          set dispatch_due_at = dispatch_due_at - interval '61 seconds'
          where task_id = ${automation.id}`,
      ),
    );
    expect(
      (await listDueEventTriggerTasks(client.db, 500)).some((due) => due.taskId === automation.id),
    ).toBe(true);
    const again = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(again.start.map((entry) => entry.id)).toEqual([claimed.start[0]!.id]);
    // Once it starts, the deadline only costs one empty claim.
    await markEventOccurrenceStarted(client.db, space.workspaceId, claimed.start[0]!.id);
    await makeDue(space, automation.id);
    expect(
      (await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id)).start,
    ).toEqual([]);
    expect((await settings(space, automation.id))?.dispatch_due_at).toBeNull();
  });

  test("a dispatcher that loses the claim leaves the winner's start deadline alone", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await deliver(space, source.id, [event("a")]);
    const deadline = async () =>
      (
        await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
          rawRows<{ at: Date | null }>(
            scoped,
            sql`select dispatch_start_deadline_at as at from scheduled_task_event_settings
              where task_id = ${automation.id}`,
          ),
        )
      )[0]?.at ?? null;
    // Two dispatchers listed the automation as due; one claims its run.
    const won = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(won.start).toHaveLength(1);
    const marked = await deadline();
    expect(marked).not.toBeNull();
    // The other finds it no longer due (or locked) and claims nothing.
    expect(
      (await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id)).start,
    ).toEqual([]);
    expect(await deadline()).toEqual(marked);
    // So a new event still makes the automation due at once.
    await deliver(space, source.id, [event("b")]);
    const due = (await settings(space, automation.id))?.dispatch_due_at;
    expect(new Date(due!).getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
  });

  test("the start deadline never holds new events back", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await deliver(space, source.id, [event("a")]);
    const [first] = (await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id))
      .start;
    await markEventOccurrenceStarted(client.db, space.workspaceId, first!.id);
    await deliver(space, source.id, [event("b")]);
    const due = (await settings(space, automation.id))?.dispatch_due_at;
    expect(new Date(due!).getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    const next = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(next.start).toHaveLength(1);
  });

  test("a failed start waits out its backoff, not the start deadline", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await deliver(space, source.id, [event("a")]);
    const [occurrence] = (
      await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id)
    ).start;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      await recordEventOccurrenceStartFailure(
        client.db,
        space.workspaceId,
        occurrence!.id,
        "Temporal unavailable",
      );
      if (attempt === 5) break;
      await makeDue(space, automation.id);
      const retry = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
      expect(retry.start.map((entry) => entry.id)).toEqual([occurrence!.id]);
    }
    // Five failures back off 160 seconds, past the one-minute start deadline.
    const due = new Date((await settings(space, automation.id))!.dispatch_due_at!).getTime();
    expect(due).toBeGreaterThan(Date.now() + 120_000);
  });

  test("the storm guard holds events back and the next run carries them together", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, { maxRunsPerHour: 1 });
    await deliver(space, source.id, [event("a")]);
    const [first] = (await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id))
      .start;
    await markEventOccurrenceStarted(client.db, space.workspaceId, first!.id);
    await deliver(space, source.id, [event("b")]);
    await deliver(space, source.id, [event("c")]);
    const held = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(held.start).toEqual([]);
    // No chat to post in yet; the automation page shows the guard instead.
    expect(held.throttleNotice).toBeNull();
    const state = await settings(space, automation.id);
    expect(state?.throttled_since).toBeTruthy();
    expect(new Date(state!.dispatch_due_at!).getTime()).toBeGreaterThan(Date.now() + 3_000_000);
    const projected = await getScheduledTaskEvents(client.db, space.workspaceId, [automation.id]);
    expect(projected.get(automation.id)?.throttledSince).toBeTruthy();
    // An hour later, both held events arrive in one run.
    await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.execute(
        sql`update scheduled_task_event_occurrences set created_at = now() - interval '61 minutes'
          where task_id = ${automation.id}`,
      ),
    );
    await makeDue(space, automation.id);
    const released = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(released.start).toHaveLength(1);
    const occurrence = await getEventOccurrenceForRun(
      client.db,
      space.workspaceId,
      released.start[0]!.id,
    );
    expect(occurrence?.events.map((entry) => entry.type)).toEqual(["b", "c"]);
    expect((await settings(space, automation.id))?.throttled_since).toBeNull();
  });

  test("the storm guard tells the owner once, in the chat the automation runs in", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, { maxRunsPerHour: 1 });
    await deliver(space, source.id, [event("a")]);
    const [first] = (await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id))
      .start;
    await markEventOccurrenceStarted(client.db, space.workspaceId, first!.id);
    const eventRun = await run(automation, "event", eventOccurrenceProducerKey(first!.id));
    const sessionId = crypto.randomUUID();
    await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.execute(
        sql`update scheduled_task_runs set session_id = ${sessionId} where id = ${eventRun.id}`,
      ),
    ).catch(() => undefined);
    await deliver(space, source.id, [event("b")]);
    const held = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    const [runRow] = await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      rawRows<{ session_id: string | null }>(
        scoped,
        sql`select session_id from scheduled_task_runs where id = ${eventRun.id}`,
      ),
    );
    if (runRow?.session_id) {
      expect(held.throttleNotice).toMatchObject({
        taskId: automation.id,
        sessionId: runRow.session_id,
        maxRunsPerHour: 1,
      });
      await deliver(space, source.id, [event("c")]);
      await makeDue(space, automation.id);
      const again = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
      expect(again.throttleNotice).toBeNull();
      expect((await settings(space, automation.id))?.throttle_notified).toBe(true);
    } else {
      // Sessions are foreign keys; without a real chat there is nothing to post in.
      expect(held.throttleNotice).toBeNull();
    }
  });

  test("a once-automation runs once and is then retired", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, { once: true });
    await deliver(space, source.id, [event("a")]);
    const dispatch = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(dispatch.start).toHaveLength(1);
    expect((await settings(space, automation.id))?.completed_at).toBeTruthy();
    // Later events no longer match.
    expect((await deliver(space, source.id, [event("b")])).matchedTaskIds).toEqual([]);
    // Not retired before its run exists.
    expect(await retireExhaustedScheduledTask(client.db, space.workspaceId, automation.id)).toBe(
      false,
    );
    const occurrenceId = dispatch.start[0]!.id;
    await markEventOccurrenceStarted(client.db, space.workspaceId, occurrenceId);
    expect(await retireExhaustedScheduledTask(client.db, space.workspaceId, automation.id)).toBe(
      false,
    );
    const eventRun = await run(automation, "event", eventOccurrenceProducerKey(occurrenceId));
    expect(await retireExhaustedScheduledTask(client.db, space.workspaceId, automation.id)).toBe(
      false,
    );
    await markScheduledTaskRunFailedIfQueued(
      client.db,
      space.workspaceId,
      eventRun.id,
      "synthetic failure",
    );
    // A failed last run is reviewed for its owner notice before retirement.
    await reviewScheduledTaskBlockers(client.db, space.workspaceId, automation.id, (facts) => ({
      kind: "none",
      reviewedRunId: facts.runs[0]?.id ?? null,
    }));
    expect(await retireExhaustedScheduledTask(client.db, space.workspaceId, automation.id)).toBe(
      true,
    );
    expect((await getScheduledTask(client.db, space.workspaceId, automation.id))?.status).toBe(
      "paused",
    );
    // Resuming re-arms it.
    await updateScheduledTask(client.db, space.workspaceId, automation.id, { status: "active" });
    await rearmScheduledTaskEvents(client.db, space.workspaceId, automation.id);
    expect((await settings(space, automation.id))?.completed_at).toBeNull();
    expect((await deliver(space, source.id, [event("c")])).matchedTaskIds).toEqual([automation.id]);
  });

  test("a once-automation whose schedule ran first completes without an event run", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, { once: true });
    await run(automation, "scheduled", `scheduled-${crypto.randomUUID()}`);
    await deliver(space, source.id, [event("a")]);
    const dispatch = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(dispatch.start).toEqual([]);
    expect(await inboxStatuses(space, automation.id)).toEqual(["skipped"]);
    expect((await settings(space, automation.id))?.completed_at).toBeTruthy();
  });

  test("repeating triggers outlive the schedule's last run; a finished once-automation does not", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    // A one-time date long past: the schedule itself has no run left.
    const spent = {
      type: "once",
      runAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      timeZone: "UTC",
    };
    const reviewedEvents = async (taskId: string) => {
      let seen: unknown = "unreviewed";
      await reviewScheduledTaskBlockers(client.db, space.workspaceId, taskId, (facts) => {
        seen = facts.task.events;
        return { kind: "none", reviewedRunId: null };
      });
      return seen;
    };

    const plain = await task(space, { schedule: spent });
    expect(await reviewedEvents(plain.id)).toBeNull();
    expect(await retireExhaustedScheduledTask(client.db, space.workspaceId, plain.id)).toBe(true);

    const listening = await task(space, { schedule: spent });
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: listening.id,
      triggers: [{ sourceId: source.id, ...everything }],
    });
    expect(await reviewedEvents(listening.id)).toEqual({ once: false, completed: false });
    expect(await retireExhaustedScheduledTask(client.db, space.workspaceId, listening.id)).toBe(
      false,
    );
    expect((await deliver(space, source.id, [event("a")])).matchedTaskIds).toEqual([listening.id]);
    // Without its triggers, the spent schedule retires it as before.
    await setScheduledTaskEvents(client.db, { ...space, taskId: listening.id, triggers: [] });
    expect(await retireExhaustedScheduledTask(client.db, space.workspaceId, listening.id)).toBe(
      true,
    );

    const waiting = await task(space);
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: waiting.id,
      triggers: [{ sourceId: source.id, ...everything }],
      once: true,
    });
    expect(await reviewedEvents(waiting.id)).toEqual({ once: true, completed: false });
    await deliver(space, source.id, [event("b")]);
    expect(
      (await claimEventTriggerDispatch(client.db, space.workspaceId, waiting.id)).start,
    ).toHaveLength(1);
    expect(await reviewedEvents(waiting.id)).toEqual({ once: true, completed: true });
  });

  test("events waiting for a paused automation are skipped", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await deliver(space, source.id, [event("a")]);
    await updateScheduledTask(client.db, space.workspaceId, automation.id, { status: "paused" });
    expect(await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id)).toEqual({
      start: [],
      throttleNotice: null,
      chainLimitNotice: null,
      ownerOnlyNotice: null,
    });
    expect(await inboxStatuses(space, automation.id)).toEqual(["skipped"]);
  });

  test("triggers keep their ids by position; removing them all drops the policy", async () => {
    const space = await workspace();
    const { source, automation, events } = await armed(space);
    const firstId = events.triggers[0]!.id;
    const updated = await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [
        {
          sourceId: source.id,
          eventTypes: ["deploy.finished"],
          conditions: [{ field: "data.env", op: "equals", value: "prod" }],
          includeOwnEvents: true,
        },
        { sourceId: source.id, ...everything, eventTypes: ["deploy.failed"] },
      ],
      maxRunsPerHour: 5,
    });
    expect(updated?.triggers[0]?.id).toBe(firstId);
    expect(updated?.triggers[0]).toMatchObject({
      eventTypes: ["deploy.finished"],
      conditions: [{ field: "data.env", op: "equals", value: "prod" }],
      includeOwnEvents: true,
      sourceKind: "webhook",
    });
    expect(updated?.maxRunsPerHour).toBe(5);
    expect(
      await setScheduledTaskEvents(client.db, { ...space, taskId: automation.id, triggers: [] }),
    ).toBeNull();
    expect((await getScheduledTaskEvents(client.db, space.workspaceId, [automation.id])).size).toBe(
      0,
    );
  });
});

// inc-prod-api-readiness-20261222: every delivery rewrote its source's row
// (and its automations' settings rows) and held those locks until it
// committed, so a burst of deliveries to one source ran one at a time and
// queued up on the database pool.
describe("concurrent deliveries to one source", () => {
  /** Deliver inside a transaction that stays open until `release` is called. */
  async function heldDelivery(space: Space, sourceId: string) {
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let recorded!: () => void;
    const delivered = new Promise<void>((resolve) => (recorded = resolve));
    const body = new TextEncoder().encode("{}");
    const done = withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.transaction(async (tx) => {
        await recordEventDeliveryInTransaction(tx, {
          accountId: space.accountId,
          workspaceId: space.workspaceId,
          sourceId,
          status: "accepted",
          reason: null,
          dedupeKey: `webhook-id:${crypto.randomUUID()}`,
          body,
          bodyBytes: body.byteLength,
          bodySha256: createHash("sha256").update(body).digest("hex"),
          headers: {},
          events: [event("held", { subject: `held-${crypto.randomUUID()}` })],
          match,
          settleMs: 0,
        });
        recorded();
        await released;
      }),
    );
    await Promise.race([delivered, done]);
    return { release, done };
  }

  /** Whether `work` finishes within `ms` (it keeps running either way). */
  async function finishesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<false>((resolve) => (timer = setTimeout(() => resolve(false), ms)));
    try {
      return await Promise.race([work.then(() => true as const), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  async function armed(space: Space) {
    const source = await webhookSource(space);
    const automation = await task(space);
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
    });
    return { source, automation };
  }

  async function lastDeliveryAt(space: Space, sourceId: string): Promise<number | null> {
    const at = (await getEventSource(client.db, space.workspaceId, sourceId))?.lastDeliveryAt;
    return at ? at.getTime() : null;
  }

  test("a delivery doesn't wait for another delivery to the same source to commit", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const held = await heldDelivery(space, source.id);
    try {
      expect(await finishesWithin(deliver(space, source.id, [event("a")]), 3_000)).toBe(true);
    } finally {
      held.release();
      await held.done;
    }
  });

  test("deliveries that queue events for the same due automation don't wait for each other", async () => {
    const space = await workspace();
    // Two sources, so the deliveries share only the automation's settings row.
    const source = await webhookSource(space);
    const other = await webhookSource(space);
    const automation = await task(space);
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [
        { sourceId: source.id, ...everything },
        { sourceId: other.id, ...everything },
      ],
    });
    await deliver(space, source.id, [event("first")]);
    const due = (await settings(space, automation.id))?.dispatch_due_at;
    expect(due).toBeTruthy();
    const held = await heldDelivery(space, source.id);
    try {
      const next = deliver(space, other.id, [event("next", { subject: "deploy-2" })]);
      expect(await finishesWithin(next, 3_000)).toBe(true);
      expect((await next).matchedTaskIds).toEqual([automation.id]);
    } finally {
      held.release();
      await held.done;
    }
    // Already due: the deliveries left the due time as it was.
    expect((await settings(space, automation.id))?.dispatch_due_at).toEqual(due);
    expect(await inboxStatuses(space, automation.id)).toEqual(["pending", "pending", "pending"]);
  });

  test("a claim that clears the due time while a delivery runs never strands its events", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await deliver(space, source.id, [event("first")]);
    expect((await settings(space, automation.id))?.dispatch_due_at).toBeTruthy();
    // A dispatcher holds the automation (as claimEventTriggerDispatch does), has
    // already read the inbox, and is about to clear the due time.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const claimHolds = new Promise<void>((resolve) => (locked = resolve));
    const claim = withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.transaction(async (tx) => {
        await tx.execute(
          sql`select task_id from scheduled_task_event_settings
            where task_id = ${automation.id} for update`,
        );
        locked();
        await released;
        await tx.execute(
          sql`update scheduled_task_event_settings set dispatch_due_at = null
            where task_id = ${automation.id}`,
        );
      }),
    );
    await claimHolds;
    const delivery = deliver(space, source.id, [event("during", { subject: "deploy-2" })]);
    const delivered = { settled: false };
    void delivery.finally(() => (delivered.settled = true));
    // The delivery reaches the settings row and waits for the claim.
    for (let waited = 0; waited < 2_000 && !delivered.settled; waited += 50) {
      const [waiting] = await shared!.admin<{ count: number }[]>`
        select count(*)::int as count from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      if (waiting!.count > 0) break;
      await Bun.sleep(50);
    }
    release();
    await claim;
    await delivery;
    // The claim never saw this delivery's event, so the delivery made it due again.
    const due = (await settings(space, automation.id))?.dispatch_due_at;
    expect(due).toBeTruthy();
    expect(new Date(due!).getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
  });

  test("an API-funded delivery and a claim lock an automation's rows in the same order", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await deliver(space, source.id, [event("first")]);
    // The previous release's claim locks the settings row, then its
    // occurrence's foreign key locks the task row.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const claimHolds = new Promise<void>((resolve) => (locked = resolve));
    const claim = withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.transaction(async (tx) => {
        await tx.execute(
          sql`select task_id from scheduled_task_event_settings
            where task_id = ${automation.id} for update`,
        );
        locked();
        await released;
        await tx.execute(
          sql`select id from scheduled_tasks where id = ${automation.id} for key share`,
        );
      }),
    );
    await claimHolds;
    // The first API-funded delivery also marks the automation as API use.
    const delivery = recordEventDelivery(client.db, {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      sourceId: source.id,
      status: "accepted",
      reason: null,
      dedupeKey: `test:${crypto.randomUUID()}`,
      body: null,
      bodyBytes: 2,
      bodySha256: createHash("sha256").update("{}").digest("hex"),
      headers: {},
      events: [event("during", { subject: "deploy-2" })],
      match,
      settleMs: 0,
      billingOrigin: "api",
    });
    const delivered = { settled: false };
    void delivery.finally(() => (delivered.settled = true)).catch(() => {});
    for (let waited = 0; waited < 2_000 && !delivered.settled; waited += 50) {
      const [waiting] = await shared!.admin<{ count: number }[]>`
        select count(*)::int as count from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      if (waiting!.count > 0) break;
      await Bun.sleep(50);
    }
    release();
    // Neither side is chosen as a deadlock victim.
    const [claimed, recorded] = await Promise.allSettled([claim, delivery]);
    expect(claimed.status).toBe("fulfilled");
    expect(recorded.status).toBe("fulfilled");
    const [origin] = await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      rawRows<{ billing_origin: string | null }>(
        scoped,
        sql`select billing_origin from scheduled_tasks where id = ${automation.id}::uuid`,
      ),
    );
    expect(origin?.billing_origin).toBe("api");
  });

  // inc-prod-event-first-billing-lock-20261224: the inbox row's foreign key
  // shares a lock on the task row, and marking the task as API use locked the
  // row against those shares, so first deliveries waited for each other.
  describe("the first API-funded deliveries to an automation", () => {
    const deliverApi = (space: Space, sourceId: string, subject: string) =>
      recordEventDelivery(client.db, {
        accountId: space.accountId,
        workspaceId: space.workspaceId,
        sourceId,
        status: "accepted",
        reason: null,
        dedupeKey: `test:${subject}`,
        body: null,
        bodyBytes: 2,
        bodySha256: createHash("sha256").update("{}").digest("hex"),
        headers: {},
        events: [event("deploy.finished", { subject })],
        match,
        settleMs: 0,
        billingOrigin: "api",
      });

    /**
     * Start `work` while a dispatcher's claim holds the automation, one after
     * the other once the one before waits for a lock, then let the claim end.
     */
    async function duringClaim(
      space: Space,
      automation: ScheduledTask,
      work: Array<() => Promise<unknown>>,
    ) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const claimHolds = new Promise<void>((resolve) => (locked = resolve));
      const claim = withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
        scoped.transaction(async (tx) => {
          await tx.execute(
            sql`select task_id from scheduled_task_event_settings
              where task_id = ${automation.id} for update`,
          );
          locked();
          await released;
          await tx.execute(
            sql`select id from scheduled_tasks where id = ${automation.id} for key share`,
          );
        }),
      );
      await claimHolds;
      const started: Promise<unknown>[] = [];
      try {
        for (const start of work) {
          const one = start();
          one.catch(() => {});
          started.push(one);
          let waiting = 0;
          for (let waited = 0; waited < 5_000 && waiting < started.length; waited += 25) {
            await Bun.sleep(25);
            const [row] = await shared!.admin<{ count: number }[]>`
              select count(*)::int as count from pg_stat_activity
              where datname = current_database() and wait_event_type = 'Lock'`;
            waiting = row!.count;
          }
          expect(waiting).toBe(started.length);
        }
      } finally {
        release();
      }
      const results = await Promise.allSettled([claim, ...started]);
      // Nobody is chosen as a deadlock victim.
      expect(results.map((result) => result.status)).toEqual(results.map(() => "fulfilled"));
    }

    async function billingOrigin(space: Space, taskId: string) {
      const [row] = await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
        rawRows<{ billing_origin: string | null }>(
          scoped,
          sql`select billing_origin from scheduled_tasks where id = ${taskId}::uuid`,
        ),
      );
      return row?.billing_origin;
    }

    const others: Array<[string, null | ((space: Space, taskId: string) => Promise<unknown>)]> = [
      ["each other", null],
      [
        "an edit",
        (space, taskId) =>
          updateScheduledTask(client.db, space.workspaceId, taskId, { name: "Renamed" }),
      ],
      ["a delete", (space, taskId) => deleteScheduledTask(client.db, space.workspaceId, taskId)],
    ];
    for (const alreadyDue of [false, true]) {
      for (const [name, other] of others) {
        test(`don't deadlock with ${name} when it is ${alreadyDue ? "already" : "not yet"} due`, async () => {
          const space = await workspace();
          const { source, automation } = await armed(space);
          if (alreadyDue) await deliver(space, source.id, [event("first")]);
          await duringClaim(space, automation, [
            () => deliverApi(space, source.id, "a"),
            () => deliverApi(space, source.id, "b"),
            ...(other ? [() => other(space, automation.id)] : []),
          ]);
          expect(await billingOrigin(space, automation.id)).toBe("api");
          expect(await inboxStatuses(space, automation.id)).toEqual(
            Array.from({ length: alreadyDue ? 3 : 2 }, () => "pending"),
          );
        });
      }
    }

    test("a burst queues every event once and marks only the automations it starts", async () => {
      const space = await workspace();
      const source = await webhookSource(space);
      const agentId = crypto.randomUUID();
      const fired = [await task(space), await task(space, { agentId }), await task(space)];
      // Same agent as an older automation, so its events never start this one.
      const skipped = await task(space, { agentId });
      const quiet = await task(space);
      for (const [automation, type] of [
        ...[...fired, skipped].map((value) => [value, "deploy.finished"] as const),
        [quiet, "deploy.started"] as const,
      ]) {
        await setScheduledTaskEvents(client.db, {
          ...space,
          taskId: automation.id,
          triggers: [{ sourceId: source.id, ...everything, eventTypes: [type] }],
        });
      }
      const other = await workspace();
      const elsewhere = await armed(other);
      const subjects = Array.from({ length: 16 }, (_, index) => `deploy-${index}`);
      // Each one twice: the second is a repeat of the same delivery.
      const recorded = await Promise.all(
        [...subjects, ...subjects].map((subject) => deliverApi(space, source.id, subject)),
      );
      expect(recorded.filter((entry) => entry.duplicate).length).toBe(subjects.length);
      for (const automation of fired) {
        expect((await inboxStatuses(space, automation.id)).length).toBe(subjects.length);
        expect(await billingOrigin(space, automation.id)).toBe("api");
      }
      for (const automation of [skipped, quiet]) {
        expect(await inboxStatuses(space, automation.id)).toEqual([]);
        expect(await billingOrigin(space, automation.id)).toBeNull();
      }
      expect(await billingOrigin(other, elsewhere.automation.id)).toBeNull();
    });
  });

  /** Until this many of the test's transactions wait for a lock. */
  async function lockWaits(wanted: number) {
    let waiting = 0;
    for (let waited = 0; waited < 5_000 && waiting < wanted; waited += 25) {
      await Bun.sleep(25);
      const [row] = await shared!.admin<{ count: number }[]>`
        select count(*)::int as count from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      waiting = row!.count;
    }
    expect(waiting).toBe(wanted);
  }

  const lockingEdits: Array<
    [
      string,
      (tx: typeof client.db, space: Space, taskId: string, sourceId: string) => Promise<unknown>,
    ]
  > = [
    [
      "an edit that saves its triggers",
      (tx, space, taskId, sourceId) =>
        setScheduledTaskEvents(tx, { ...space, taskId, triggers: [{ sourceId, ...everything }] }),
    ],
    [
      "an edit that resumes it",
      (tx, space, taskId) => rearmScheduledTaskEvents(tx, space.workspaceId, taskId),
    ],
  ];
  for (const [name, change] of lockingEdits) {
    test(`a claim doesn't deadlock with ${name}`, async () => {
      const space = await workspace();
      const { source, automation } = await armed(space);
      await deliver(space, source.id, [event("first")]);
      // The edit holds the task row, then writes the settings row.
      let claim!: ReturnType<typeof claimEventTriggerDispatch>;
      const edit = updateScheduledTask(client.db, space.workspaceId, automation.id, {
        name: "Renamed",
        beforeUpdateCommit: async (tx) => {
          claim = claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
          claim.catch(() => {});
          await Promise.race([claim, lockWaits(1)]);
          await change(tx, space, automation.id, source.id);
        },
      });
      expect((await edit).name).toBe("Renamed");
      // The claim left the automation due, and one after the edit starts it.
      expect(await claim).toMatchObject({ start: [], taskHeld: true });
      const after = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
      expect(after.start.length).toBe(1);
      expect(after.taskHeld).toBeUndefined();
      expect(await inboxStatuses(space, automation.id)).toEqual(["batched"]);
    });
  }

  test("a claim that refuses an event doesn't deadlock with a delivery", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await deliver(space, source.id, [event("first")]);
    // Hold the queued event, so the claim stops just before it records the refusal.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const inboxHeld = new Promise<void>((resolve) => (locked = resolve));
    const holder = withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.transaction(async (tx) => {
        await tx.execute(
          sql`select id from scheduled_task_event_inbox where task_id = ${automation.id} for update`,
        );
        locked();
        await released;
      }),
    );
    await inboxHeld;
    const claim = claimEventTriggerDispatch(client.db, space.workspaceId, automation.id, 0);
    claim.catch(() => {});
    let delivery: ReturnType<typeof deliver> | undefined;
    try {
      await lockWaits(1);
      // It queues its event, which refers to the task row, then waits for the settings row.
      delivery = deliver(space, source.id, [event("during", { subject: "deploy-2" })]);
      delivery.catch(() => {});
      await lockWaits(2);
    } finally {
      release();
    }
    await holder;
    await delivery;
    expect((await claim).start).toEqual([]);
    expect(await inboxStatuses(space, automation.id)).toEqual(["skipped", "pending"]);
    const refused = await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      rawRows<{ error: string }>(
        scoped,
        sql`select error from scheduled_task_runs where task_id = ${automation.id}::uuid`,
      ),
    );
    expect(refused.map((row) => row.error)).toEqual(["chain_limit"]);
  });

  describe("deliveries from different sources that refuse an automation's run", () => {
    type Listener = { id: string; sourceId: string; type: string };

    /**
     * Automations with ids that sort by `order`, all oldest first as listed.
     * Of those with the same `agent`, a delivery starts only the oldest and
     * refuses the others.
     */
    async function ordered(space: Space, specs: Array<{ order: number; agent?: string }>) {
      const suffix = crypto.randomUUID().slice(8);
      const ids: string[] = [];
      for (const [index, spec] of specs.entries()) {
        const { id: created } = await task(space, spec.agent ? { agentId: spec.agent } : {});
        const id = `${spec.order.toString(16).padStart(8, "0")}${suffix}`;
        await shared!.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx`update scheduled_tasks set id = ${id},
            created_at = now() - make_interval(mins => ${specs.length - index}) where id = ${created}`;
        });
        // With triggers on again, so the execution digest covers the new id.
        await shared!.admin`update scheduled_tasks set updated_at = now() where id = ${id}`;
        ids.push(id);
      }
      return ids;
    }

    async function listen(space: Space, listeners: Listener[]) {
      for (const taskId of new Set(listeners.map((entry) => entry.id))) {
        await setScheduledTaskEvents(client.db, {
          ...space,
          taskId,
          triggers: listeners
            .filter((entry) => entry.id === taskId)
            .map((entry) => ({
              sourceId: entry.sourceId,
              ...everything,
              eventTypes: [entry.type],
            })),
        });
      }
    }

    const deliveryInput = (
      space: Space,
      sourceId: string,
      types: string[],
      billingOrigin?: "api",
    ): Parameters<typeof recordEventDelivery>[1] => ({
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      sourceId,
      status: "accepted",
      reason: null,
      dedupeKey: `test:${crypto.randomUUID()}`,
      body: null,
      bodyBytes: 2,
      bodySha256: createHash("sha256").update("{}").digest("hex"),
      headers: {},
      events: types.map((type) => event(type)),
      match,
      settleMs: 0,
      ...(billingOrigin ? { billingOrigin } : {}),
    });

    const send = (...args: Parameters<typeof deliveryInput>): ReturnType<typeof deliver> =>
      recordEventDelivery(client.db, deliveryInput(...args));

    /** Run `first` into a held row, then `second` until it waits or ends, then let go. */
    async function crossing(
      space: Space,
      hold: ReturnType<typeof sql>,
      first: () => ReturnType<typeof deliver>,
      second: () => ReturnType<typeof deliver>,
    ) {
      let release!: () => void;
      const released = new Promise<void>((resolve) => (release = resolve));
      let locked!: () => void;
      const holds = new Promise<void>((resolve) => (locked = resolve));
      const holder = withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
        scoped.transaction(async (tx) => {
          await tx.execute(hold);
          locked();
          await released;
        }),
      );
      await holds;
      const started = [first()];
      started[0]!.catch(() => {});
      try {
        await lockWaits(1);
        started.push(second());
        started[1]!.catch(() => {});
        await Promise.race([started[1], lockWaits(2)]);
      } finally {
        release();
      }
      await holder;
      // Neither delivery is chosen as a deadlock victim.
      return await Promise.all(started);
    }

    async function refusedRuns(space: Space, taskIds: string[]) {
      const rows = await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
        rawRows<{ producer_key: string }>(
          scoped,
          sql`select producer_key from scheduled_task_runs
            where task_id = any(${`{${taskIds.join(",")}}`}::uuid[])
              and error = 'duplicate_agent_run'`,
        ),
      );
      return rows.map((row) => row.producer_key).sort();
    }

    const refusedBy = (delivery: Awaited<ReturnType<typeof deliver>>, taskIds: string[]) =>
      taskIds.map((id) => `scheduled-task-event-duplicate:${delivery.delivery.id}:${id}`);

    test("one that first marks it as API use doesn't deadlock with one that refuses it", async () => {
      const space = await workspace();
      const [one, two] = [await webhookSource(space), await webhookSource(space)];
      const agent = crypto.randomUUID();
      const [starts, refused, gate] = (await ordered(space, [
        { order: 1, agent },
        { order: 2, agent },
        { order: 3 },
      ])) as [string, string, string];
      await listen(space, [
        ...[starts, refused, gate].map((id) => ({ id, sourceId: one.id, type: "one" })),
        { id: starts, sourceId: two.id, type: "two" },
        { id: refused, sourceId: two.id, type: "three" },
      ]);
      const [first] = await crossing(
        space,
        sql`select task_id from scheduled_task_event_settings
          where task_id = ${gate}::uuid for update`,
        // Refuses `refused` and marks the other two.
        () => send(space, one.id, ["one"], "api"),
        // Marks `starts`, then `refused`.
        () => send(space, two.id, ["two", "three"], "api"),
      );
      expect(await refusedRuns(space, [starts, refused, gate])).toEqual(
        refusedBy(first!, [refused]),
      );
      const origins = await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
        rawRows<{ billing_origin: string | null }>(
          scoped,
          sql`select billing_origin from scheduled_tasks where workspace_id = ${space.workspaceId}::uuid`,
        ),
      );
      expect(origins.map((row) => row.billing_origin)).toEqual(["api", "api", "api"]);
      expect(await inboxStatuses(space, starts)).toEqual(["pending", "pending"]);
      expect(await inboxStatuses(space, refused)).toEqual(["pending"]);
      expect(await inboxStatuses(space, gate)).toEqual(["pending"]);
    });

    test("one never waits to record a refusal, and the streak's next one records it", async () => {
      const space = await workspace();
      const source = await webhookSource(space);
      const agent = crypto.randomUUID();
      const [starts, refused] = (await ordered(space, [
        { order: 1, agent },
        { order: 2, agent },
      ])) as [string, string];
      await listen(
        space,
        [starts, refused].map((id) => ({ id, sourceId: source.id, type: "one" })),
      );
      // Like an earlier release's delivery: holds the refused automation, then
      // needs the settings of the one this delivery starts.
      let delivered: Awaited<ReturnType<typeof deliver>> | undefined;
      await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
        scoped.transaction(async (tx) => {
          await tx.execute(
            sql`select id from scheduled_tasks where id = ${refused}::uuid for no key update`,
          );
          const delivery = send(space, source.id, ["one"]);
          delivery.catch(() => {});
          delivered = await Promise.race([delivery, lockWaits(1).then(() => undefined)]);
          await tx.execute(
            sql`select task_id from scheduled_task_event_settings
              where task_id = ${starts}::uuid for no key update`,
          );
        }),
      );
      expect(delivered?.matchedTaskIds).toEqual([starts]);
      expect(await refusedRuns(space, [refused])).toEqual([]);
      const next = await send(space, source.id, ["one"]);
      await send(space, source.id, ["one"]);
      expect(await refusedRuns(space, [refused])).toEqual(refusedBy(next, [refused]));
      expect(await inboxStatuses(space, starts)).toEqual(["pending", "pending", "pending"]);
    });

    test("one that adds nothing to a streak reads that before it locks settings, and locks no refused automation", async () => {
      const space = await workspace();
      const source = await webhookSource(space);
      const agent = crypto.randomUUID();
      const [starts, ...refused] = (await ordered(space, [
        { order: 1, agent },
        { order: 2, agent },
        { order: 3, agent },
      ])) as [string, string, string];
      await listen(
        space,
        [starts, ...refused].map((id) => ({ id, sourceId: source.id, type: "one" })),
      );
      const first = await send(space, source.id, ["one"]);
      // A row lock leaves its transaction in the row's xmax.
      const lockers = () =>
        shared!.admin<{ id: string; locker: string }[]>`
          select id, xmax::text as locker from scheduled_tasks
          where id = any(${refused}::uuid[]) order by id`;
      const before = await lockers();
      const statements: string[] = [];
      await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
        scoped.transaction(async (tx) => {
          const execute = tx.execute.bind(tx);
          tx.execute = ((query: Parameters<typeof execute>[0]) => {
            statements.push(new PgDialect().sqlToQuery(query as ReturnType<typeof sql>).sql);
            return execute(query);
          }) as typeof tx.execute;
          await recordEventDeliveryInTransaction(tx, deliveryInput(space, source.id, ["one"]));
        }),
      );
      expect(await lockers()).toEqual(before);
      expect(await refusedRuns(space, refused)).toEqual(refusedBy(first, refused).sort());
      const settingsAt = statements.findIndex((text) =>
        text.includes("update scheduled_task_event_settings"),
      );
      const runsAt = statements
        .map((text) => text.includes("scheduled_task_runs"))
        .lastIndexOf(true);
      expect(settingsAt).toBeGreaterThan(0);
      expect(runsAt).toBeGreaterThanOrEqual(0);
      expect(runsAt).toBeLessThan(settingsAt);
    });
  });

  test("an earlier release's delivery and this one lock a source's rows in the same order", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await deliver(space, source.id, [event("first")]);
    // Quiet for a while: the next delivery refreshes the source and moves the due time.
    await withWorkspaceRls(client.db, space.workspaceId, async (scoped) => {
      await scoped.execute(
        sql`update event_sources set last_delivery_at = null where id = ${source.id}::uuid`,
      );
      await scoped.execute(
        sql`update scheduled_task_event_settings set dispatch_due_at = null
          where task_id = ${automation.id}::uuid`,
      );
    });
    // An earlier release's delivery writes the settings row, then the source row.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const oldHolds = new Promise<void>((resolve) => (locked = resolve));
    const old = withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.transaction(async (tx) => {
        await tx.execute(
          sql`update scheduled_task_event_settings set dispatch_due_at = now()
            where task_id = ${automation.id}::uuid`,
        );
        locked();
        await released;
        await tx.execute(
          sql`update event_sources set last_delivery_at = now() where id = ${source.id}::uuid`,
        );
      }),
    );
    await oldHolds;
    const delivery = deliver(space, source.id, [event("during", { subject: "deploy-2" })]);
    const delivered = { settled: false };
    void delivery.finally(() => (delivered.settled = true)).catch(() => {});
    for (let waited = 0; waited < 2_000 && !delivered.settled; waited += 50) {
      const [waiting] = await shared!.admin<{ count: number }[]>`
        select count(*)::int as count from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'`;
      if (waiting!.count > 0) break;
      await Bun.sleep(50);
    }
    release();
    // Neither side is chosen as a deadlock victim.
    const [older, newer] = await Promise.allSettled([old, delivery]);
    expect(older.status).toBe("fulfilled");
    expect(newer.status).toBe("fulfilled");
    expect((await settings(space, automation.id))?.dispatch_due_at).toBeTruthy();
  });

  test("an earlier due time still moves the automation's due time forward", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space);
    await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.execute(
        sql`update scheduled_task_event_settings set quiet_seconds = 30
          where task_id = ${automation.id}`,
      ),
    );
    await deliver(space, source.id, [event("first")]);
    const first = new Date((await settings(space, automation.id))!.dispatch_due_at!).getTime();
    await withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.execute(
        sql`update scheduled_task_event_settings set dispatch_due_at = now() + interval '1 hour'
          where task_id = ${automation.id}`,
      ),
    );
    await deliver(space, source.id, [event("second")]);
    const second = new Date((await settings(space, automation.id))!.dispatch_due_at!).getTime();
    expect(Math.abs(second - first)).toBeLessThan(10_000);
  });

  test("the source's last delivery time is kept to the minute, never waiting on its row", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    expect(await lastDeliveryAt(space, source.id)).toBeNull();
    await deliver(space, source.id, [event("a")]);
    const first = await lastDeliveryAt(space, source.id);
    expect(first).not.toBeNull();
    await deliver(space, source.id, [event("b")]);
    expect(await lastDeliveryAt(space, source.id)).toBe(first);
    await shared!.admin`update event_sources set last_delivery_at = now() - interval '2 minutes'
      where id = ${source.id}`;
    const stale = await lastDeliveryAt(space, source.id);
    await deliver(space, source.id, [event("c")]);
    expect(await lastDeliveryAt(space, source.id)).toBeGreaterThan(stale! + 60_000);
    // A source edit holding its row doesn't hold deliveries back: they skip the refresh.
    await shared!.admin`update event_sources set last_delivery_at = now() - interval '2 minutes'
      where id = ${source.id}`;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const editHolds = new Promise<void>((resolve) => (locked = resolve));
    const edit = withWorkspaceRls(client.db, space.workspaceId, (scoped) =>
      scoped.transaction(async (tx) => {
        await tx.execute(
          sql`update event_sources set name = 'Deploys (renamed)' where id = ${source.id}`,
        );
        locked();
        await released;
      }),
    );
    await editHolds;
    try {
      expect(await finishesWithin(deliver(space, source.id, [event("d")]), 3_000)).toBe(true);
    } finally {
      release();
      await edit;
    }
  });
});

describe("one run per subject, after a quiet period (migration 1873)", () => {
  async function armed(
    space: Space,
    policy: { runPerSubject?: boolean; quietSeconds?: number | null; maxRunsPerHour?: number },
    runMode?: "new_session_per_run" | "reusable_session",
  ) {
    const source = await webhookSource(space);
    const automation = await task(space, runMode ? { runMode } : {});
    const events = await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
      ...policy,
    });
    return { source, automation, events: events! };
  }

  async function force(write: (tx: postgres.TransactionSql) => Promise<unknown>) {
    await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await write(tx);
    });
  }

  /** Move every pending inbox row of the automation `seconds` into the past. */
  async function age(taskId: string, seconds: number, where: "all" | "first" = "all") {
    await force(
      (tx) => tx`update scheduled_task_event_inbox
        set created_at = created_at - make_interval(secs => ${seconds})
        where task_id = ${taskId} and status = 'pending'
          and (${where} = 'all' or id = (select id from scheduled_task_event_inbox
            where task_id = ${taskId} and status = 'pending' order by created_at, id limit 1))`,
    );
  }

  async function subjectsOf(space: Space, occurrenceId: string) {
    const occurrence = await getEventOccurrenceForRun(client.db, space.workspaceId, occurrenceId);
    return occurrence?.summaries.map((summary) => [summary.subject, summary.type]);
  }

  test("the policy is stored, read back, kept when omitted and cleared with null", async () => {
    const space = await workspace();
    const { source, automation, events } = await armed(space, {
      runPerSubject: true,
      quietSeconds: 120,
    });
    expect(events).toMatchObject({ runPerSubject: true, quietSeconds: 120 });
    const kept = await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
      maxRunsPerHour: 10,
    });
    expect(kept).toMatchObject({ runPerSubject: true, quietSeconds: 120, maxRunsPerHour: 10 });
    const cleared = await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
      runPerSubject: false,
      quietSeconds: null,
    });
    expect(cleared).toMatchObject({ runPerSubject: false, quietSeconds: null });
    const plain = await armed(space, {});
    expect(plain.events).toMatchObject({ runPerSubject: false, quietSeconds: null });
  });

  test("events about different subjects start separate runs, each carrying its own events", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, { runPerSubject: true });
    const at = (seconds: number) => ({
      occurredAt: new Date(Date.now() - 10_000 + seconds * 1000),
    });
    await deliver(space, source.id, [
      event("opened", { subject: "acme/api#1", ...at(1) }),
      event("opened", { subject: "acme/api#2", ...at(2) }),
      event("synchronize", { subject: "acme/api#1", ...at(3) }),
      event("ping", { subject: null, ...at(4) }),
    ]);
    const dispatch = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(dispatch.start).toHaveLength(3);
    const groups = await Promise.all(dispatch.start.map((entry) => subjectsOf(space, entry.id)));
    expect(groups).toEqual(
      expect.arrayContaining([
        [
          ["acme/api#1", "opened"],
          ["acme/api#1", "synchronize"],
        ],
        [["acme/api#2", "opened"]],
        [[null, "ping"]],
      ]),
    );
    expect(await inboxStatuses(space, automation.id)).toEqual([
      "batched",
      "batched",
      "batched",
      "batched",
    ]);
    await expectStartDeadline(space, automation.id);
  });

  test("without the policy every subject still shares one run", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, {});
    await deliver(space, source.id, [
      event("opened", { subject: "acme/api#1" }),
      event("opened", { subject: "acme/api#2" }),
    ]);
    const dispatch = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(dispatch.start).toHaveLength(1);
  });

  test("a quiet period waits until the burst settles, and at most three times its length", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, { runPerSubject: true, quietSeconds: 60 });
    await deliver(space, source.id, [event("synchronize", { subject: "acme/api#1" })]);
    // The delivery makes it due once the quiet period could have passed.
    const due = new Date((await settings(space, automation.id))!.dispatch_due_at!).getTime();
    expect(due).toBeGreaterThan(Date.now() + 50_000);
    await makeDue(space, automation.id);
    const early = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(early.start).toEqual([]);
    expect(await inboxStatuses(space, automation.id)).toEqual(["pending"]);
    const rescheduled = new Date((await settings(space, automation.id))!.dispatch_due_at!);
    expect(rescheduled.getTime()).toBeGreaterThan(Date.now() + 50_000);
    // Another push 50 seconds later starts the quiet period again.
    await age(automation.id, 50);
    await deliver(space, source.id, [event("synchronize", { subject: "acme/api#1" })]);
    await age(automation.id, 30);
    await makeDue(space, automation.id);
    expect(
      (await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id)).start,
    ).toEqual([]);
    // Quiet for a full period: one run carries both pushes.
    await age(automation.id, 31);
    await makeDue(space, automation.id);
    const settled = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(settled.start).toHaveLength(1);
    expect(await subjectsOf(space, settled.start[0]!.id)).toEqual([
      ["acme/api#1", "synchronize"],
      ["acme/api#1", "synchronize"],
    ]);
    await markEventOccurrenceStarted(client.db, space.workspaceId, settled.start[0]!.id);
    // A steady stream still runs once its first event waited three periods.
    await deliver(space, source.id, [event("synchronize", { subject: "acme/api#2" })]);
    await age(automation.id, 181, "first");
    await deliver(space, source.id, [event("synchronize", { subject: "acme/api#2" })]);
    await makeDue(space, automation.id);
    const capped = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(capped.start).toHaveLength(1);
  });

  test("a subject waits while its previous run is starting or its chat works; others go ahead", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, { runPerSubject: true });
    await deliver(space, source.id, [event("opened", { subject: "acme/api#1" })]);
    const [first] = (await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id))
      .start;
    // Its run has not started yet: a push to it waits, another pull request goes ahead.
    await deliver(space, source.id, [
      event("synchronize", { subject: "acme/api#1", occurredAt: new Date(Date.now() - 2_000) }),
      event("opened", { subject: "acme/api#2", occurredAt: new Date(Date.now() - 1_000) }),
    ]);
    const meanwhile = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    // The first occurrence comes back as a start retry until it is marked started.
    expect(meanwhile.start.map((entry) => entry.id)).toContain(first!.id);
    const other = meanwhile.start.filter((entry) => entry.id !== first!.id);
    expect(other).toHaveLength(1);
    expect(await subjectsOf(space, other[0]!.id)).toEqual([["acme/api#2", "opened"]]);
    expect((await inboxStatuses(space, automation.id)).sort()).toEqual([
      "batched",
      "batched",
      "pending",
    ]);
    // Started, with a chat that is still working.
    await markEventOccurrenceStarted(client.db, space.workspaceId, first!.id);
    await markEventOccurrenceStarted(client.db, space.workspaceId, other[0]!.id);
    const eventRun = await run(automation, "event", eventOccurrenceProducerKey(first!.id));
    const session = await createSession(client.db, {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      initialMessage: "Review it",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility: "workspace_shared",
      subjectId: space.subjectId,
      createdBy: { kind: "subject", subjectId: space.subjectId },
    } as Parameters<typeof createSession>[1]);
    await force(async (tx) => {
      await tx`update scheduled_task_runs set status = 'dispatched', session_id = ${session.id}
        where id = ${eventRun.id}`;
      await tx`update sessions set status = 'running' where id = ${session.id}`;
    });
    await makeDue(space, automation.id);
    const working = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(working.start).toEqual([]);
    // It is checked again shortly.
    const recheck = new Date((await settings(space, automation.id))!.dispatch_due_at!).getTime();
    expect(recheck).toBeGreaterThan(Date.now() + 20_000);
    expect(recheck).toBeLessThan(Date.now() + 40_000);
    // The chat settles: the waiting push becomes its own run.
    await force((tx) => tx`update sessions set status = 'idle' where id = ${session.id}`);
    await makeDue(space, automation.id);
    const after = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(after.start).toHaveLength(1);
    expect(await subjectsOf(space, after.start[0]!.id)).toEqual([["acme/api#1", "synchronize"]]);
    await expectStartDeadline(space, automation.id);
  });

  test("an automation that continues one chat never holds a subject for that chat", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, { runPerSubject: true }, "reusable_session");
    await deliver(space, source.id, [event("opened", { subject: "acme/api#1" })]);
    const [first] = (await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id))
      .start;
    await markEventOccurrenceStarted(client.db, space.workspaceId, first!.id);
    // The kept chat is working on pull request 1.
    const eventRun = await run(automation, "event", eventOccurrenceProducerKey(first!.id));
    const session = await createSession(client.db, {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      initialMessage: "Review it",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility: "workspace_shared",
      subjectId: space.subjectId,
      createdBy: { kind: "subject", subjectId: space.subjectId },
    } as Parameters<typeof createSession>[1]);
    await force(async (tx) => {
      await tx`update scheduled_task_runs set status = 'dispatched', session_id = ${session.id}
        where id = ${eventRun.id}`;
      await tx`update sessions set status = 'running' where id = ${session.id}`;
    });
    // Pushes to both pull requests still start their runs; the overlap
    // policy decides what the working chat does with them.
    await deliver(space, source.id, [
      event("synchronize", { subject: "acme/api#1", occurredAt: new Date(Date.now() - 2_000) }),
      event("synchronize", { subject: "acme/api#2", occurredAt: new Date(Date.now() - 1_000) }),
    ]);
    await makeDue(space, automation.id);
    const next = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(next.start).toHaveLength(2);
    expect(await inboxStatuses(space, automation.id)).toEqual(["batched", "batched", "batched"]);
  });

  test("a chat that never settles holds its subject for at most two hours", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, { runPerSubject: true });
    await deliver(space, source.id, [event("opened", { subject: "acme/api#1" })]);
    const [first] = (await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id))
      .start;
    await deliver(space, source.id, [event("synchronize", { subject: "acme/api#1" })]);
    expect(
      (await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id)).start.map(
        (entry) => entry.id,
      ),
    ).toEqual([first!.id]);
    await force(
      (tx) => tx`update scheduled_task_event_occurrences
        set created_at = now() - interval '121 minutes' where id = ${first!.id}`,
    );
    await makeDue(space, automation.id);
    const released = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(released.start.map((entry) => entry.id)).toContain(first!.id);
    expect(released.start).toHaveLength(2);
  });

  test("the storm guard counts each subject's run and holds the rest", async () => {
    const space = await workspace();
    const { source, automation } = await armed(space, { runPerSubject: true, maxRunsPerHour: 2 });
    await deliver(space, source.id, [
      event("opened", { subject: "acme/api#1" }),
      event("opened", { subject: "acme/api#2" }),
      event("opened", { subject: "acme/api#3" }),
    ]);
    const dispatch = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(dispatch.start).toHaveLength(2);
    expect(await inboxStatuses(space, automation.id)).toEqual(["batched", "batched", "pending"]);
    expect((await settings(space, automation.id))?.throttled_since).toBeTruthy();
    // The two runs must start within a minute; once they have, the rest
    // wait for the hour.
    await expectStartDeadline(space, automation.id);
    for (const started of dispatch.start) {
      await markEventOccurrenceStarted(client.db, space.workspaceId, started.id);
    }
    await makeDue(space, automation.id);
    const held = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(held.start).toEqual([]);
    const state = await settings(space, automation.id);
    expect(new Date(state!.dispatch_due_at!).getTime()).toBeGreaterThan(Date.now() + 3_000_000);
  });

  test("a once-automation takes every subject in its one run", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const automation = await task(space);
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
      once: true,
      runPerSubject: true,
    });
    await deliver(space, source.id, [
      event("opened", { subject: "acme/api#1" }),
      event("opened", { subject: "acme/api#2" }),
    ]);
    const dispatch = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(dispatch.start).toHaveLength(1);
  });
});

describe("a blocked automation with no chat tells its owner in the inbox (migrations 1562, 1571)", () => {
  const sync = "opengeni_private.sync_scheduled_task_blocker_inbox_notice_v1(uuid)";

  async function blockWith(
    space: Space,
    automation: ScheduledTask,
    state: "paused" | "notified",
  ): Promise<string> {
    // A refused occurrence, as dispatch records it (no accepted execution).
    const failed = await recordScheduledTaskAdmissionRefusal(client.db, {
      workspaceId: space.workspaceId,
      taskId: automation.id,
      taskAuthorityRevision: automation.authorityRevision,
      taskExecutionDigest: automation.executionDigest,
      triggerType: "event",
      producerKey: `scheduled-task-event:${crypto.randomUUID()}`,
      reason: "scheduled_authority_unavailable",
      retryable: false,
    });
    await reviewScheduledTaskBlockers(client.db, space.workspaceId, automation.id, () => ({
      kind: "block",
      state,
      reason: "scheduled_agent_unavailable",
      message: "Its agent was deleted or is no longer shared.",
      blockedRunId: failed.id,
      blockedSince: new Date(),
      reviewedRunId: failed.id,
      notice: null,
    }));
    return failed.id;
  }

  async function inbox(taskId: string) {
    const rows = await shared!.admin<
      {
        status: string;
        title: string;
        subtitle: string;
        body: string;
        link: { url: string; label: string };
        recipient_subject_id: string;
        source_key: string;
      }[]
    >`select status, title, subtitle, body, link, recipient_subject_id, source_key
      from opengeni_private.inbox_items
      where session_id is null and source_key like ${`scheduled-task-blocker:${taskId}:%`}
      order by created_at, source_key`;
    return [...rows];
  }

  test("the runtime may sync the notice (1571)", async () => {
    const [grant] = await shared!.admin<{ allowed: boolean }[]>`
      select has_function_privilege('opengeni_app', ${sync}, 'EXECUTE') as allowed`;
    expect(grant!.allowed).toBe(true);
  });

  test("the owner is told once per blocked episode, and it resolves when cleared", async () => {
    const space = await workspace();
    const automation = await task(space, { owner: space.subjectId });
    // Refusals are recorded only while it is active, so the paused episode comes last.
    const first = await blockWith(space, automation, "notified");
    const [notice] = await inbox(automation.id);
    expect(notice).toMatchObject({
      status: "open",
      title: "Automation needs attention",
      subtitle: "When something happens",
      body: "Its agent was deleted or is no longer shared.",
      recipient_subject_id: space.subjectId,
      source_key: `scheduled-task-blocker:${automation.id}:${first}`,
      link: {
        url: `/workspaces/${space.workspaceId}/automations?taskId=${automation.id}`,
        label: "Open automation",
      },
    });
    // A new blocked episode replaces it; the earlier one is settled.
    const second = await blockWith(space, automation, "paused");
    expect(
      (await inbox(automation.id)).map((row) => [row.source_key.split(":").at(-1), row.status]),
    ).toEqual([
      [first, "resolved"],
      [second, "open"],
    ]);
    expect((await inbox(automation.id)).at(-1)).toMatchObject({
      title: "Automation paused itself",
      body: "Its agent was deleted or is no longer shared. It stays paused until someone resumes it.",
    });
    await reviewScheduledTaskBlockers(client.db, space.workspaceId, automation.id, () => ({
      kind: "clear",
      reviewedRunId: null,
    }));
    expect((await inbox(automation.id)).every((row) => row.status === "resolved")).toBe(true);
    // An automation no person owns tells nobody.
    const unowned = await task(space);
    await blockWith(space, unowned, "paused");
    expect(await inbox(unowned.id)).toEqual([]);
    // Deleting the automation settles its notice.
    const moved = await task(space, { owner: space.subjectId });
    await blockWith(space, moved, "notified");
    expect((await inbox(moved.id)).map((row) => row.status)).toEqual(["open"]);
    await deleteScheduledTask(client.db, space.workspaceId, moved.id);
    expect((await inbox(moved.id)).every((row) => row.status === "resolved")).toBe(true);
  });
});

describe("Opengeni's own events (migration 1105)", () => {
  /** Test setup past the lifecycle guards: links that real runs make through their own paths. */
  async function force(write: (tx: postgres.TransactionSql) => Promise<unknown>) {
    await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await write(tx);
    });
  }

  async function member(space: Space) {
    const subjectId = `member-${crypto.randomUUID()}`;
    await grantWorkspaceAccess(client.db, {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      subjectId,
      permissions: ["sessions:read", "sessions:create"],
    });
    return subjectId;
  }

  async function chat(
    space: Space,
    owner: string,
    visibility: "user_private" | "workspace_shared" = "user_private",
  ) {
    const session = await createSession(client.db, {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      initialMessage: "Weekly report",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      visibility: "workspace_shared",
      subjectId: owner,
      createdBy: { kind: "subject", subjectId: owner },
    } as Parameters<typeof createSession>[1]);
    const turn = await enqueueSessionTurnForTest(client.db, {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      sessionId: session.id,
      triggerEventId: crypto.randomUUID(),
      temporalWorkflowId: `session-${session.id}`,
      source: "api",
      prompt: "Write the weekly report",
      resources: [],
      tools: [],
      model: "scripted-model",
      reasoningEffort: "medium",
      sandboxBackend: "none",
      metadata: {},
      initiator: { kind: "service", subjectId: "host" },
    });
    // The person's own message, past the managed-human checks a real prompt passes.
    await force(
      (
        tx,
      ) => tx`update session_turns set initiator_kind = 'subject', initiator_subject_id = ${owner}
        where id = ${turn.id}`,
    );
    if (visibility === "user_private") {
      // Only me creation runs through organization lifecycle checks; the
      // visibility is what matters here, so set it directly past them.
      const personal = await createWorkspace(client.db, {
        accountId: space.accountId,
        name: "Personal",
      });
      await force(async (tx) => {
        const [membership] = await tx<{ id: string }[]>`
          insert into organization_memberships
            (account_id, subject_id, role, status, personal_workspace_id, authorization_revision)
          values (${space.accountId}, ${owner}, 'member', 'active', ${personal.id}, 1)
          on conflict (account_id, subject_id) do update set status = 'active'
          returning id`;
        await tx`update sessions set visibility = 'user_private', owner_subject_id = ${owner},
            owner_organization_membership_id = ${membership!.id}
          where id = ${session.id}`;
      });
    }
    return { sessionId: session.id, turnId: turn.id };
  }

  type Chat = Awaited<ReturnType<typeof chat>>;

  async function listen(space: Space, owner = space.subjectId) {
    const { source } = await createEventSource(client.db, {
      accountId: space.accountId,
      workspaceId: space.workspaceId,
      createdBySubjectId: owner,
      kind: "workspace",
      name: "This workspace",
      ownerSubjectId: owner,
      visibility: "private",
    });
    return source;
  }

  async function append(target: Chat, space: Space, type: string, payload: unknown = {}) {
    return appendSessionEvents(client.db, space.workspaceId, target.sessionId, [
      { type: type as never, turnId: target.turnId, payload },
    ]);
  }

  async function facts(space: Space) {
    const rows = await shared!.admin<
      {
        id: string;
        type: string;
        session_id: string | null;
        subject_id: string | null;
        automation_id: string | null;
        automation_run_id: string | null;
        chain_depth: number;
        data: Record<string, unknown>;
      }[]
    >`select id, type, session_id, subject_id, automation_id, automation_run_id, chain_depth, data
      from workspace_activity_events where workspace_id = ${space.workspaceId}
      order by created_at, id`;
    return [...rows];
  }

  async function seen(space: Space, sourceId: string, subjectId: string) {
    const read = await listWorkspaceActivityEventsForSource(client.db, {
      workspaceId: space.workspaceId,
      sourceId,
      subjectId,
      position: { since: new Date(Date.now() - 10 * 60_000), afterXact: "0", legacySince: null },
      limit: 100,
    });
    return read.events;
  }

  test("chat facts are written for offered types once someone listens", async () => {
    const space = await workspace();
    const report = await chat(space, space.subjectId);
    await append(report, space, "turn.completed", { output: "Nobody listens yet" });
    expect(await facts(space)).toEqual([]);
    await listen(space);
    await append(report, space, "session.status.changed", { status: "idle" });
    await append(report, space, "turn.completed", { maintenance: true, output: "Compacted" });
    const [done] = await append(report, space, "turn.completed", {
      output: `  ${"x".repeat(1_500)}`,
    });
    await append(report, space, "turn.failed", { code: "model_error", error: "The model failed" });
    await append(report, space, "session.requiresAction", {
      approvals: [{ display: { toolName: "github_merge" } }, { name: "slack_post" }],
    });
    await append(report, space, "session.humanInput.requested", {
      request: { questions: [{ prompt: "Which branch?" }, { label: "no prompt" }] },
    });
    const written = await facts(space);
    expect(written.map((fact) => fact.type)).toEqual([
      "turn.completed",
      "turn.failed",
      "session.requiresAction",
      "session.humanInput.requested",
    ]);
    expect(written[0]).toMatchObject({
      id: done!.id,
      session_id: report.sessionId,
      subject_id: space.subjectId,
      automation_id: null,
      automation_run_id: null,
      chain_depth: 0,
    });
    expect((written[0]!.data.answerExcerpt as string).length).toBe(1_000);
    expect(written[1]!.data).toEqual({
      error: { code: "model_error", message: "The model failed" },
    });
    expect(written[2]!.data).toEqual({ tools: ["github_merge", "slack_post"] });
    expect(written[3]!.data).toEqual({ questions: ["Which branch?"] });
  });

  test("a fact that cannot be written never fails the chat's event", async () => {
    const space = await workspace();
    await listen(space);
    const report = await chat(space, space.subjectId);
    await shared!.admin.unsafe("revoke insert on workspace_activity_events from opengeni_app");
    try {
      const [recorded] = await append(report, space, "turn.completed", {
        output: "Still recorded",
      });
      expect(recorded?.type).toBe("turn.completed");
    } finally {
      await shared!.admin.unsafe("grant insert on workspace_activity_events to opengeni_app");
    }
    expect(await facts(space)).toEqual([]);
  });

  test("a trigger sees the chats and usage its owner may see", async () => {
    const space = await workspace();
    const bob = await member(space);
    const adaSource = await listen(space);
    const bobSource = await listen(space, bob);
    const privateChat = await chat(space, bob);
    const sharedChat = await chat(space, bob, "workspace_shared");
    await append(privateChat, space, "turn.completed", { output: "Private" });
    await append(sharedChat, space, "turn.completed", { output: "Shared" });
    expect(
      (await seen(space, adaSource.id, space.subjectId)).map((fact) => fact.sessionId),
    ).toEqual([sharedChat.sessionId]);
    const bobSees = await seen(space, bobSource.id, bob);
    expect(bobSees.map((fact) => fact.sessionId)).toEqual([
      privateChat.sessionId,
      sharedChat.sessionId,
    ]);
    expect(bobSees[0]).toMatchObject({ subjectId: bob, chainDepth: 0, automationRunId: null });

    const period = `period-${crypto.randomUUID()}`;
    await shared!.admin`insert into opengeni_private.workspace_allowance_notifications
        (account_id, workspace_id, period_key, subject_id, threshold, payload)
      values (${space.accountId}, ${space.workspaceId}, ${period}, '', 0.8,
          ${shared!.admin.json({ used: 80, limit: 100, resetsAt: "2026-12-01T00:00:00.000Z" })}),
        (${space.accountId}, ${space.workspaceId}, ${period}, ${bob}, 1,
          ${shared!.admin.json({ used: 10, limit: 10 })}),
        (${space.accountId}, ${space.workspaceId}, ${period}, '', -1, '{}'::jsonb)`;
    const usage = (events: { type: string; sessionId: string | null; data: unknown }[]) =>
      events.filter((fact) => fact.sessionId === null).map((fact) => [fact.type, fact.data]);
    expect(usage(await seen(space, adaSource.id, space.subjectId))).toEqual([
      [
        "usage.threshold_reached",
        {
          scope: "workspace",
          threshold: 0.8,
          usedCredits: 80,
          limitCredits: 100,
          period,
          periodEnd: "2026-12-01T00:00:00.000Z",
        },
      ],
      ["usage.period_reset", { scope: "workspace", period }],
    ]);
    const memberUsage = {
      scope: "member",
      threshold: 1,
      usedCredits: 10,
      limitCredits: 10,
      period,
    };
    expect(
      usage(await seen(space, bobSource.id, bob)).sort(([a], [b]) =>
        String(a).localeCompare(String(b)),
      ),
    ).toEqual([
      ["usage.exhausted", memberUsage],
      ["usage.threshold_reached", memberUsage],
    ]);
  });

  test("an automation run's chats carry its run and depth, a person's agent chats do not", async () => {
    const space = await workspace();
    await listen(space);
    const automation = await task(space);
    const automationRun = await run(automation, "scheduled", `scheduled-${crypto.randomUUID()}`);
    const runChat = await chat(space, space.subjectId);
    await force(
      (tx) => tx`update session_turns set scheduled_task_run_id = ${automationRun.id}
      where id = ${runChat.turnId}`,
    );
    const helper = await chat(space, space.subjectId);
    await force(
      (tx) => tx`update sessions set parent_turn_id = ${runChat.turnId}
      where id = ${helper.sessionId}`,
    );
    const personal = await chat(space, space.subjectId);
    const personalHelper = await chat(space, space.subjectId);
    await force(
      (tx) => tx`update sessions set parent_turn_id = ${personal.turnId}
      where id = ${personalHelper.sessionId}`,
    );
    await append(runChat, space, "turn.completed", { output: "Run done" });
    await append(helper, space, "turn.completed", { output: "Helper done" });
    await append(personalHelper, space, "turn.completed", { output: "Mine" });
    const written = await facts(space);
    const caused = {
      automation_id: automation.id,
      automation_run_id: automationRun.id,
      chain_depth: 1,
    };
    expect(written[0]).toMatchObject({ session_id: runChat.sessionId, ...caused });
    expect(written[1]).toMatchObject({ session_id: helper.sessionId, ...caused });
    expect(written[2]).toMatchObject({
      session_id: personalHelper.sessionId,
      automation_run_id: null,
      chain_depth: 0,
    });
  });

  test("event runs are one deeper than their deepest event, and the limit skips past 3", async () => {
    const space = await workspace();
    const source = await webhookSource(space);
    const automation = await task(space);
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
    });
    await deliver(space, source.id, [
      event("shallow", { chainDepth: 1 }),
      event("deep", { chainDepth: 2 }),
    ]);
    const first = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(first.chainLimitNotice).toBeNull();
    const occurrenceId = first.start[0]!.id;
    await markEventOccurrenceStarted(client.db, space.workspaceId, occurrenceId);
    const eventRun = await run(automation, "event", eventOccurrenceProducerKey(occurrenceId));
    const runChat = await chat(space, space.subjectId);
    await force(
      (tx) => tx`update scheduled_task_runs set session_id = ${runChat.sessionId}
      where id = ${eventRun.id}`,
    );
    const [stored] = await shared!.admin<{ chain_depth: number }[]>`
      select chain_depth from scheduled_task_runs where id = ${eventRun.id}`;
    expect(stored?.chain_depth).toBe(3);

    // The third run's events would start a fourth: left out, recorded, told once.
    await deliver(space, source.id, [event("loop", { chainDepth: 3 }), event("fresh")]);
    const limited = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(limited.start).toHaveLength(1);
    const carried = await getEventOccurrenceForRun(
      client.db,
      space.workspaceId,
      limited.start[0]!.id,
    );
    expect(carried?.events.map((entry) => entry.type)).toEqual(["fresh"]);
    expect(limited.chainLimitNotice).toEqual({
      taskId: automation.id,
      taskName: automation.name,
      sessionId: runChat.sessionId,
      maxChainDepth: 3,
      limitedEvents: 1,
    });
    const receipts = await shared!.admin<{ status: string; error: string; trigger_type: string }[]>`
      select status, error, trigger_type from scheduled_task_runs
      where task_id = ${automation.id} and error = 'chain_limit'`;
    expect([...receipts]).toEqual([
      { status: "skipped", error: "chain_limit", trigger_type: "event" },
    ]);
    // Blocker review never mistakes the chain limit for a broken automation.
    let reviewed: string[] = [];
    await reviewScheduledTaskBlockers(client.db, space.workspaceId, automation.id, (review) => {
      reviewed = review.runs.map((entry) => entry.id);
      return { kind: "none", reviewedRunId: null };
    });
    expect(reviewed).toEqual([eventRun.id]);

    await markEventOccurrenceStarted(client.db, space.workspaceId, limited.start[0]!.id);
    await deliver(space, source.id, [event("loop again", { chainDepth: 5 })]);
    const again = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    expect(again).toEqual({
      start: [],
      throttleNotice: null,
      chainLimitNotice: null,
      ownerOnlyNotice: null,
    });
    expect((await inboxStatuses(space, automation.id)).sort()).toEqual([
      "batched",
      "batched",
      "batched",
      "skipped",
      "skipped",
    ]);
  });

  test("facts are removed after 24 hours", async () => {
    const space = await workspace();
    await listen(space);
    const report = await chat(space, space.subjectId);
    await append(report, space, "turn.completed", { output: "Old" });
    await append(report, space, "turn.failed", { error: "Recent" });
    const [old] = await facts(space);
    await shared!
      .admin`update workspace_activity_events set created_at = now() - interval '25 hours'
      where workspace_id = ${space.workspaceId} and id = ${old!.id}`;
    await pruneEventIntake(client.db, {
      bodyRetentionSeconds: 604_800,
      eventRetentionSeconds: 2_592_000,
    });
    expect((await facts(space)).map((fact) => fact.type)).toEqual(["turn.failed"]);
  });

  test("the feed says whether everyone in the workspace may see a chat or usage fact", async () => {
    const space = await workspace();
    const bob = await member(space);
    const adaSource = await listen(space);
    const bobSource = await listen(space, bob);
    const privateChat = await chat(space, bob);
    const sharedChat = await chat(space, bob, "workspace_shared");
    // A shared chat row started in Bob's private Slack thread is his alone.
    const slackChat = await chat(space, bob, "workspace_shared");
    const connectionId = crypto.randomUUID();
    await shared!.admin`insert into connections
        (id, account_id, workspace_id, provider_domain, kind, status, credential_encrypted)
      values (${connectionId}, ${space.accountId}, ${space.workspaceId}, 'slack.com',
        'app_install', 'active', '\\x00'::bytea)`;
    await shared!.admin`insert into slack_interactions
        (account_id, workspace_id, connection_id, slack_team_id, slack_channel_id,
         slack_thread_ts, route_key, triggering_provider_event_id, owning_subject_id,
         visibility, session_reservation_id)
      values (${space.accountId}, ${space.workspaceId}, ${connectionId}, 'T1', 'D1',
        '1700000000.0001', ${`route-${crypto.randomUUID()}`}, 'Ev1', ${bob}, 'private',
        (select root_session_id from sessions where id = ${slackChat.sessionId}))`;
    await append(privateChat, space, "turn.completed", { output: "Private" });
    await append(sharedChat, space, "turn.completed", { output: "Shared" });
    await append(slackChat, space, "turn.completed", { output: "Slack DM" });
    await shared!.admin`insert into opengeni_private.workspace_allowance_notifications
        (account_id, workspace_id, period_key, subject_id, threshold, payload)
      values (${space.accountId}, ${space.workspaceId}, ${`period-${crypto.randomUUID()}`},
        ${bob}, 1, ${shared!.admin.json({ used: 10, limit: 10 })})`;
    // Ada never hears Bob's private Slack thread, though its chat row is shared.
    expect(
      (await seen(space, adaSource.id, space.subjectId))
        .filter((fact) => fact.sessionId !== null)
        .map((fact) => fact.sessionId),
    ).toEqual([sharedChat.sessionId]);
    const bobSees = await seen(space, bobSource.id, bob);
    expect(bobSees.map((fact) => [fact.sessionId, fact.sharedWithWorkspace])).toEqual([
      [privateChat.sessionId, false],
      [sharedChat.sessionId, true],
      [slackChat.sessionId, false],
      [null, false],
      [null, false],
    ]);
  });

  test("the feed says whether everyone in the workspace may see a meeting, as it is now", async () => {
    const space = await workspace();
    const source = await listen(space);
    const actor = { workspaceId: space.workspaceId, subjectId: space.subjectId };
    const meeting = async (title: string, visibility: "private" | "workspace") => {
      const recordingId = crypto.randomUUID();
      await createRecording(client.db, {
        ...actor,
        accountId: space.accountId,
        recordingId,
        title,
        visibility,
        tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm" }],
      });
      return recordingId;
    };
    const privateMeeting = await meeting("Salary talk", "private");
    const sharedMeeting = await meeting("Standup", "workspace");
    const madePrivate = await meeting("Hiring plan", "workspace");
    await updateRecording(client.db, { ...actor, recordingId: madePrivate, visibility: "private" });
    const read = await listWorkspaceRecordingEventsForSource(client.db, {
      workspaceId: space.workspaceId,
      sourceId: source.id,
      subjectId: space.subjectId,
      position: { since: new Date(Date.now() - 10 * 60_000), afterXact: "0", legacySince: null },
      limit: 100,
    });
    const sharedOf = new Map(
      read.events.map((fact) => [fact.recordingId, fact.sharedWithWorkspace] as const),
    );
    expect(sharedOf.get(privateMeeting)).toBe(false);
    expect(sharedOf.get(sharedMeeting)).toBe(true);
    // Its earlier events were about a shared meeting; it is private now.
    expect(sharedOf.get(madePrivate)).toBe(false);
  });

  test("a read looks up the new facts among the stored events, however many are stored", async () => {
    const space = await workspace();
    const source = await listen(space);
    const report = await chat(space, space.subjectId);
    const recording = async (title: string) =>
      await createRecording(client.db, {
        accountId: space.accountId,
        workspaceId: space.workspaceId,
        subjectId: space.subjectId,
        recordingId: crypto.randomUUID(),
        title,
        visibility: "workspace",
        tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm" }],
      });
    await append(report, space, "turn.completed", { output: "Delivered" });
    await recording("Delivered");
    const window = {
      workspaceId: space.workspaceId,
      sourceId: source.id,
      subjectId: space.subjectId,
      position: { since: new Date(Date.now() - 10 * 60_000), afterXact: "0", legacySince: null },
      limit: 100,
    };
    const store = async (ids: string[]) =>
      await shared!.admin`
        insert into inbound_events (account_id, workspace_id, source_id, type, occurred_at, summary,
          external_id)
        select ${space.accountId}::uuid, ${space.workspaceId}::uuid, ${source.id}::uuid, 'x', now(),
          'x', id from unnest(${ids}::text[]) id`;
    const delivered = [
      ...(await listWorkspaceActivityEventsForSource(client.db, window)).events,
      ...(await listWorkspaceRecordingEventsForSource(client.db, window)).events,
    ];
    expect(delivered.length).toBeGreaterThan(1);
    await store([
      ...delivered.map(({ id }) => id),
      ...Array.from({ length: 3_000 }, () => crypto.randomUUID()),
    ]);
    await shared!.admin`vacuum (analyze) inbound_events`;
    await append(report, space, "turn.failed", { code: "model_error", error: "New" });
    await recording("New");

    for (const list of [
      listWorkspaceActivityEventsForSource,
      listWorkspaceRecordingEventsForSource,
    ]) {
      const { events, read } = await client.db.transaction(async (tx) => {
        const rowsRead = async () => {
          const [row] = await rawRows<{ rows: string }>(
            tx as never,
            sql`select pg_stat_get_xact_tuples_returned('inbound_events'::regclass) as rows`,
          );
          return Number(row!.rows);
        };
        const before = await rowsRead();
        const found = await list(tx as never, window);
        return { events: found.events, read: (await rowsRead()) - before };
      });
      expect(events).toHaveLength(1);
      expect(delivered.map(({ id }) => id)).not.toContain(events[0]!.id);
      // Reading the stored events through would be 3,000.
      expect(read).toBeLessThan(100);
    }
  });

  test("a private event makes its run owner-only; other readers of the history see only which event", async () => {
    const space = await workspace();
    const bob = await member(space);
    const source = await listen(space);
    // A shared automation of the owner's, listening to their own "This workspace".
    const automation = await task(space, { owner: space.subjectId });
    expect(automation.visibility).toBe("workspace");
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
    });
    const transcriptReady = (title: string, visibility: string, secondsAgo: number) =>
      event("recording.transcript.ready", {
        occurredAt: new Date(Date.now() - secondsAgo * 1_000),
        subject: title,
        summary: `Transcript ready: ${title}`,
        actor: { kind: "unknown", name: null },
        data: { visibility, recordingId: crypto.randomUUID(), title },
      });
    const occurrenceOf = async (events: StoredEventInput[]) => {
      await deliver(space, source.id, events);
      const dispatch = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
      expect(dispatch.start).toHaveLength(1);
      const id = dispatch.start[0]!.id;
      await markEventOccurrenceStarted(client.db, space.workspaceId, id);
      return (await getEventOccurrenceForRun(client.db, space.workspaceId, id))!;
    };

    const mixed = await occurrenceOf([
      transcriptReady("Salary talk", "private", 2),
      transcriptReady("Standup", "workspace", 1),
    ]);
    expect(mixed.summaries.map((summary) => [summary.subject, summary.ownerOnly])).toEqual([
      ["Salary talk", true],
      ["Standup", false],
    ]);
    const mixedKey = eventOccurrenceProducerKey(mixed.id);
    expect(await eventProducerOwnerOnly(client.db, space.workspaceId, mixedKey)).toBe(true);
    const history = mixed.summaries;
    const owner = space.subjectId;
    expect(
      eventSummariesForReader(history, {
        ownerSubjectId: owner,
        readerSubjectId: ownPrivateSubject(bob),
      }),
    ).toEqual([
      expect.objectContaining({
        type: "recording.transcript.ready",
        ownerOnly: true,
        subject: null,
        summary: "",
        url: null,
        actor: { kind: "unknown", name: null },
      }),
      expect.objectContaining({ subject: "Standup", summary: "Transcript ready: Standup" }),
    ]);
    expect(
      eventSummariesForReader(history, {
        ownerSubjectId: owner,
        readerSubjectId: ownPrivateSubject(owner),
      }).map((summary) => summary.subject),
    ).toEqual(["Salary talk", "Standup"]);
    // A key or service reading the history is not the owner either.
    expect(
      eventSummariesForReader(history, { ownerSubjectId: owner, readerSubjectId: null })[0]
        ?.summary,
    ).toBe("");
    // History stored before ownerOnly was stated keeps This workspace events from others.
    const legacy = history.map(({ ownerOnly: _, ...rest }) => rest);
    expect(
      eventSummariesForReader(legacy, {
        ownerSubjectId: owner,
        readerSubjectId: ownPrivateSubject(bob),
      }).map((summary) => summary.subject),
    ).toEqual([null, null]);
    expect(
      eventSummariesForReader(legacy, {
        ownerSubjectId: owner,
        readerSubjectId: ownPrivateSubject(owner),
      }).map((summary) => summary.subject),
    ).toEqual(["Salary talk", "Standup"]);

    const sharedOnly = await occurrenceOf([transcriptReady("Retro", "workspace", 1)]);
    expect(sharedOnly.summaries[0]?.ownerOnly).toBe(false);
    const sharedKey = eventOccurrenceProducerKey(sharedOnly.id);
    expect(await eventProducerOwnerOnly(client.db, space.workspaceId, sharedKey)).toBe(false);
    // An event that doesn't say counts as private.
    const unsaid = await occurrenceOf([
      event("turn.completed", { actor: { kind: "unknown", name: null }, data: {} }),
    ]);
    expect(unsaid.summaries[0]?.ownerOnly).toBe(true);
  });

  test("only This workspace events can be owner-only", async () => {
    const space = await workspace();
    const source = await webhookSource(space, "private");
    const automation = await task(space, { owner: space.subjectId });
    await setScheduledTaskEvents(client.db, {
      ...space,
      taskId: automation.id,
      triggers: [{ sourceId: source.id, ...everything }],
    });
    await deliver(space, source.id, [event("deploy", { data: { visibility: "private" } })]);
    const dispatch = await claimEventTriggerDispatch(client.db, space.workspaceId, automation.id);
    const occurrence = await getEventOccurrenceForRun(
      client.db,
      space.workspaceId,
      dispatch.start[0]!.id,
    );
    expect(occurrence?.summaries[0]?.ownerOnly).toBeUndefined();
  });
});
