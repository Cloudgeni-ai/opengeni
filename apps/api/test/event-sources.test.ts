import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { WEBHOOK_FORMAT_PRESETS, type ScheduledTask } from "@opengeni/contracts";
import type { EventOccurrenceToStart } from "@opengeni/db";
import {
  createGitHubWebhookIntake,
  eventRouteSecret,
  reconcileGitHubWebhookDeliveries,
  signStandardWebhook,
  type ApiRouteDeps,
  type GitHubWebhookIntake,
  type GitHubWebhookIntakeOptions,
  type GitHubWebhookRedeliveryPort,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  appendSessionEvents,
  bindAuthorizedGitHubInstallationRepositories,
  claimEventSourceFeed,
  claimMcpEventSubscription,
  claimRecordingTranscriptVersion,
  completeRecordingTranscriptVersion,
  createConnection,
  createDb,
  createRecording,
  finalizeRecording,
  saveRecordingNote,
  markRecordingChunksUploaded,
  reserveRecordingChunks,
  createOrganizationApiKey,
  createWorkspace,
  deleteGitHubInstallationBinding,
  dropMcpEventSubscriptionWebhook,
  encryptEnvironmentValue,
  ensureMcpEventSubscriptionWebhook,
  ensureExternalIdentity,
  EVENT_DISPATCH_SETTLE_MS,
  EventFeedLeaseLostError,
  eventOccurrenceProducerKey,
  finishEventSourceFeedStep,
  getScheduledTask,
  GITHUB_REMOVED_REPOSITORY_HOLD_MS,
  githubInstallationRouteKey,
  integrationBackendSettingsCache,
  listGitHubInstallationAccessForWorkspace,
  markEventOccurrenceStarted,
  recordEventSourceFeedDelivery,
  sessionListChangesFor,
  wakeWorkspaceEventSourceFeeds,
  withBillingOriginOverride,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { waitFor } from "@opengeni/testing/process";
import {
  type FakeMcpEventsProfile,
  type FakeMcpEventsServer,
  type FakeMcpEventType,
  startFakeMcpEventsServer,
} from "@opengeni/testing/mcp-events-server";
import { testSettings } from "@opengeni/testing/settings";
// Microsoft's documented common alert schema payloads; see the fixture's test in core.
import azureMonitorAlerts from "../../../packages/core/test/fixtures/azure-monitor-common-alert-schema.json";
import { createApp, type AppDependencies } from "../src/app";
import {
  dispatchDueEventTriggers,
  startEventTriggerDispatchPump,
  startWorkspaceFactWakes,
} from "../src/event-trigger-dispatch";
import {
  runPendingGitHubInstallationRepositoryResyncs,
  settleGitHubInstallationRepositorySyncs,
} from "../src/github-installation-sync";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import {
  addMcpEventSource,
  pumpDueEventSourceFeeds,
  pumpDueMcpEventSubscriptions,
} from "@opengeni/core";

let shared: SharedTestDatabase;
let db: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("event-sources");
  if (!acquired) throw new Error("Event source tests require real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
});

const noop = async () => undefined;
const memberPermissions = [
  "workspace:read",
  "sessions:read",
  "sessions:create",
  "sessions:control",
  "scheduled_tasks:run",
  "scheduled_tasks:manage",
];

async function fixture(options: {
  enabled: boolean;
  mcpServers?: Array<{
    id: string;
    name: string;
    url: string;
    connectionRef?: { providerDomain: string; kind: "oauth2"; subjectScope: "subject" };
  }>;
  github?: { webhookSecret: string; appSlug: string; api: AppDependencies["githubAppApi"] };
  eventSourceFetch?: typeof fetch;
  webhookBaseUrl?: string;
  nangoSecretKey?: string;
  intake?: Partial<Omit<GitHubWebhookIntakeOptions, "settings">>;
}) {
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('Event source fixture') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Team workspace" });
  const token = crypto.randomUUID();
  await createOrganizationApiKey(db.db, {
    accountId,
    name: "Service fixture",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: [
      "workspace:read",
      "workspace:admin",
      "members:manage",
      "sessions:read",
      "sessions:create",
      "sessions:control",
      "scheduled_tasks:run",
      "scheduled_tasks:manage",
      "account:admin",
    ],
  });
  const settings = testSettings({
    productAccessMode: "configured",
    sandboxBackend: "none",
    publicBaseUrl: "https://opengeni.example",
    environmentsEncryptionKey: randomBytes(32).toString("base64"),
    eventTriggersEnabled: options.enabled,
    mcpServers: options.mcpServers ?? [],
    ...(options.webhookBaseUrl ? { webhookBaseUrl: options.webhookBaseUrl } : {}),
    ...(options.nangoSecretKey ? { nangoSecretKey: options.nangoSecretKey } : {}),
    ...(options.github
      ? {
          githubWebhookSecret: options.github.webhookSecret,
          githubAppSlug: options.github.appSlug,
        }
      : {}),
  });
  const bus = new MemoryEventBus();
  const intake: GitHubWebhookIntake | undefined = options.intake
    ? createGitHubWebhookIntake({ queueDb: db.db, settings, ...options.intake })
    : undefined;
  const dependencies = {
    db: db.db,
    bus,
    settings,
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    managedAuth: null,
    ...(options.github ? { githubAppApi: options.github.api } : {}),
    ...(options.eventSourceFetch ? { eventSourceFetch: options.eventSourceFetch } : {}),
    ...(intake ? { githubWebhookIntake: intake } : {}),
  } as unknown as AppDependencies;
  const app = createApp(dependencies);
  const source = "example:instance";
  const service = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const person = async (permissions: string[]) => {
    const identity = await ensureExternalIdentity(db.db, {
      accountId,
      source,
      externalId: crypto.randomUUID(),
    });
    const added = await app.request(`/v1/workspaces/${workspace.id}/external-members`, {
      method: "POST",
      headers: service,
      body: JSON.stringify({
        identity: { source, externalId: identity.externalId },
        permissions,
        operationId: crypto.randomUUID(),
      }),
    });
    expect(added.status).toBe(200);
    return {
      subjectId: identity.subjectId,
      headers: {
        ...service,
        "x-opengeni-external-actor": encodeURIComponent(
          JSON.stringify({
            mode: "external",
            identity: { source, externalId: identity.externalId },
          }),
        ),
      },
    };
  };
  const owner = await person(memberPermissions);
  const other = await person(memberPermissions);
  const sources = `/v1/workspaces/${workspace.id}/event-sources`;
  const tasks = `/v1/workspaces/${workspace.id}/scheduled-tasks`;
  const json = async (response: Response) => (await response.json()) as Record<string, any>;
  const createAutomation = async (headers: Record<string, string>, events: unknown) =>
    await app.request(tasks, {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "Triage new orders",
        schedule: { type: "manual" },
        agentConfig: {
          prompt: "Look at the new order and flag anything unusual",
          resources: [],
          tools: [],
          metadata: {},
          sandboxBackend: "none",
        },
        events,
      }),
    });
  const deliver = async (
    webhookUrl: string,
    secret: string,
    body: string,
    webhookId = `msg_${crypto.randomUUID()}`,
  ) =>
    await app.request(new URL(webhookUrl).pathname, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...signStandardWebhook({ secret, webhookId, body }),
      },
      body,
    });
  return {
    app,
    dependencies,
    bus,
    settings,
    intake,
    workspace,
    service,
    owner,
    other,
    sources,
    tasks,
    json,
    createAutomation,
    deliver,
  };
}

async function makeDue(workspaceId: string): Promise<void> {
  await shared.admin`update scheduled_task_event_settings set dispatch_due_at = now() - interval '1 second'
    where workspace_id = ${workspaceId} and dispatch_due_at is not null`;
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** The first-party MCP tools as an agent in the workspace calls them. */
async function agent(
  f: Fixture,
  subjectId: string,
  metadata: Record<string, unknown> = {},
  permissions = ["scheduled_tasks:manage", "scheduled_tasks:run"],
) {
  const server = buildOpenGeniMcpServer(f.dependencies as unknown as ApiRouteDeps, {
    accountId: f.workspace.accountId,
    workspaceId: f.workspace.id,
    subjectId,
    permissions,
    metadata,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "event-agent-tools-test", version: "1" });
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = (await client.callTool({ name, arguments: args })) as {
      isError?: boolean;
      content: Array<{ text?: string }>;
    };
    const text = result.content.map((item) => item.text ?? "").join("\n");
    if (result.isError) return { error: text };
    return JSON.parse(text) as Record<string, any>;
  };
  return { client, call, close: () => Promise.all([client.close(), server.close()]) };
}

/** A separate agent per run, so a test needs no chat. */
const separateAgent = {
  runMode: "new_session_per_run",
  agentConfig: { prompt: "Summarize the new order", resources: [], metadata: {} },
};

describe("event sources", () => {
  test("everything answers as absent while event triggers are off", async () => {
    const f = await fixture({ enabled: false });
    expect((await f.app.request(f.sources, { headers: f.owner.headers })).status).toBe(404);
    const created = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ kind: "webhook", adapter: "standard", name: "Orders" }),
    });
    expect(created.status).toBe(404);
    const intake = await f.app.request(`/v1/webhooks/events/${crypto.randomUUID()}`, {
      method: "POST",
      body: "{}",
    });
    expect(intake.status).toBe(404);
    const automation = await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: crypto.randomUUID(), eventTypes: ["order.created"] }],
    });
    expect(automation.status).toBe(422);
    const config = await f.json(await f.app.request("/v1/config/client"));
    expect(config.eventTriggers).toEqual({ enabled: false });
  });

  test("a signed delivery wakes the automation whose trigger matches it", async () => {
    const f = await fixture({ enabled: true });
    const created = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ kind: "webhook", adapter: "standard", name: "Orders" }),
    });
    expect(created.status).toBe(201);
    const { source, signingSecret } = await f.json(created);
    expect(signingSecret).toStartWith("whsec_");
    expect(source.webhookUrl).toStartWith("https://opengeni.example/v1/webhooks/events/");
    expect(source).toMatchObject({ kind: "webhook", adapter: "standard", visibility: "private" });

    // A private source is invisible to other members and unusable by their automations.
    expect(
      (await f.app.request(`${f.sources}/${source.id}`, { headers: f.other.headers })).status,
    ).toBe(404);
    const foreign = await f.createAutomation(f.other.headers, {
      triggers: [{ sourceId: source.id, eventTypes: ["order.created"] }],
    });
    expect(foreign.status).toBe(422);

    const automationResponse = await f.createAutomation(f.owner.headers, {
      triggers: [
        {
          sourceId: source.id,
          eventTypes: ["order.*"],
          conditions: [{ field: "data.total", op: "exists" }],
        },
      ],
    });
    expect(automationResponse.status).toBe(201);
    const automation = await f.json(automationResponse);
    expect(automation.events).toMatchObject({
      maxRunsPerHour: 30,
      once: false,
      triggers: [{ sourceId: source.id, eventTypes: ["order.*"], includeOwnEvents: false }],
    });

    const unsigned = await f.app.request(new URL(source.webhookUrl).pathname, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ type: "order.created", data: { total: 12 } }),
    });
    expect(unsigned.status).toBe(401);

    const body = JSON.stringify({
      type: "order.created",
      timestamp: new Date().toISOString(),
      data: { id: "ord_1", total: 129, title: "Order 1" },
    });
    const accepted = await f.deliver(source.webhookUrl, signingSecret, body, "msg_order_1");
    expect(accepted.status).toBe(200);
    expect(await f.json(accepted)).toMatchObject({ status: "accepted" });
    const repeated = await f.deliver(source.webhookUrl, signingSecret, body, "msg_order_1");
    expect(repeated.status).toBe(200);

    // Data that does not satisfy the condition is stored but fires nothing.
    const unmatched = await f.deliver(
      source.webhookUrl,
      signingSecret,
      JSON.stringify({ type: "order.created", data: { id: "ord_2" } }),
    );
    expect(unmatched.status).toBe(200);

    const deliveries = await f.json(
      await f.app.request(`${f.sources}/${source.id}/deliveries`, { headers: f.owner.headers }),
    );
    expect(deliveries.deliveries.map((delivery: any) => delivery.status)).toEqual([
      "accepted",
      "accepted",
      "rejected",
    ]);
    expect(deliveries.deliveries[1]).toMatchObject({
      duplicateCount: 1,
      bodyRetained: true,
      eventTypes: ["order.created"],
    });
    expect(deliveries.deliveries[2]).toMatchObject({
      bodyRetained: false,
      eventIds: [],
      eventTypes: [],
    });

    const events = await f.json(
      await f.app.request(`${f.sources}/${source.id}/events`, { headers: f.owner.headers }),
    );
    expect(events.events).toHaveLength(2);
    expect(events.events[1]).toMatchObject({
      type: "order.created",
      subject: "ord_1",
      summary: "Order 1",
      data: { id: "ord_1", total: 129 },
    });
    const types = await f.json(
      await f.app.request(`${f.sources}/${source.id}/event-types`, { headers: f.owner.headers }),
    );
    expect(types.eventTypes.map((entry: any) => entry.type)).toEqual(["order.created"]);

    const started: EventOccurrenceToStart[] = [];
    const dispatch = () =>
      dispatchDueEventTriggers({
        db: db.db,
        settings: f.settings,
        bus: f.bus,
        startRun: async (occurrence) => {
          if (occurrence.workspaceId === f.workspace.id) started.push(occurrence);
        },
      });
    await makeDue(f.workspace.id);
    await dispatch();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ taskId: automation.id, workspaceId: f.workspace.id });

    // A replay fires its events again, even though the source sent them before.
    const replay = await f.app.request(
      `${f.sources}/${source.id}/deliveries/${deliveries.deliveries[1].id}/replay`,
      { method: "POST", headers: f.owner.headers },
    );
    expect(replay.status).toBe(201);
    const replayed = await f.json(replay);
    expect(replayed.delivery).toMatchObject({
      status: "accepted",
      replayOfDeliveryId: deliveries.deliveries[1].id,
    });
    expect(replayed.delivery.eventIds).toHaveLength(1);
    await makeDue(f.workspace.id);
    await dispatch();
    expect(started).toHaveLength(2);

    const tested = await f.app.request(`${f.sources}/${source.id}/test`, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ type: "order.created", data: { total: 1 } }),
    });
    expect(tested.status).toBe(201);
    expect(await f.json(tested)).toMatchObject({
      event: { type: "order.created", data: { total: 1 } },
      matchedAutomationIds: [automation.id],
    });

    // Rotating the secret retires the old one at once.
    const rotated = await f.json(
      await f.app.request(`${f.sources}/${source.id}/rotate-secret`, {
        method: "POST",
        headers: f.owner.headers,
      }),
    );
    expect(rotated.signingSecret).not.toBe(signingSecret);
    expect((await f.deliver(source.webhookUrl, signingSecret, body)).status).toBe(401);
    expect((await f.deliver(source.webhookUrl, rotated.signingSecret, body)).status).toBe(200);

    // A source automations still use is kept until their triggers go.
    expect(
      (
        await f.app.request(`${f.sources}/${source.id}`, {
          method: "DELETE",
          headers: f.owner.headers,
        })
      ).status,
    ).toBe(409);
    const cleared = await f.app.request(`${f.tasks}/${automation.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ events: { triggers: [] } }),
    });
    expect(cleared.status).toBe(200);
    expect((await f.json(cleared)).events).toBeUndefined();
    expect(
      (
        await f.app.request(`${f.sources}/${source.id}`, {
          method: "DELETE",
          headers: f.owner.headers,
        })
      ).status,
    ).toBe(200);
    expect((await f.deliver(source.webhookUrl, rotated.signingSecret, body)).status).toBe(404);
  });

  test("a run-once automation finishes after its first event run, and turning it on re-arms it", async () => {
    const f = await fixture({ enabled: true });
    const { source, signingSecret } = await f.json(
      await f.app.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify({ kind: "webhook", adapter: "standard", name: "Deploys" }),
      }),
    );
    const automation = await f.json(
      await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId: source.id, eventTypes: ["deploy.finished"] }],
        once: true,
      }),
    );
    expect(automation.events).toMatchObject({ once: true, completedAt: null });
    const started: EventOccurrenceToStart[] = [];
    const dispatch = async () => {
      await makeDue(f.workspace.id);
      await dispatchDueEventTriggers({
        db: db.db,
        settings: f.settings,
        bus: f.bus,
        startRun: async (occurrence) => {
          if (occurrence.workspaceId === f.workspace.id) started.push(occurrence);
        },
      });
    };
    const deploy = () =>
      f.deliver(
        source.webhookUrl,
        signingSecret,
        JSON.stringify({ type: "deploy.finished", data: { id: crypto.randomUUID() } }),
      );
    const read = async () =>
      await f.json(
        await f.app.request(`${f.tasks}/${automation.id}`, { headers: f.owner.headers }),
      );

    expect((await deploy()).status).toBe(200);
    await dispatch();
    expect(started).toHaveLength(1);
    const finished = await read();
    expect(finished.status).toBe("active");
    expect(finished.events.completedAt).not.toBeNull();

    // Finished, it no longer listens.
    expect((await deploy()).status).toBe(200);
    await dispatch();
    expect(started).toHaveLength(1);

    // Turning it on again listens for the next one, not the ones it missed.
    const resumed = await f.app.request(`${f.tasks}/${automation.id}/resume`, {
      method: "POST",
      headers: f.owner.headers,
    });
    expect(resumed.status).toBe(200);
    expect((await f.json(resumed)).events.completedAt).toBeNull();
    await dispatch();
    expect(started).toHaveLength(1);
    expect((await deploy()).status).toBe(200);
    await dispatch();
    expect(started).toHaveLength(2);
    expect((await read()).events.completedAt).not.toBeNull();
  });

  test("a turned-off source logs deliveries without firing, and replays once it is back on", async () => {
    const f = await fixture({ enabled: true });
    const { source, signingSecret } = await f.json(
      await f.app.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify({ kind: "webhook", adapter: "standard", name: "Orders" }),
      }),
    );
    const automation = await f.json(
      await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId: source.id, eventTypes: ["order.created"] }],
        once: true,
      }),
    );
    expect(automation.events).toMatchObject({ once: true, completedAt: null });
    const off = await f.app.request(`${f.sources}/${source.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ status: "disabled" }),
    });
    expect(await f.json(off)).toMatchObject({
      status: "disabled",
      statusReason: "Turned off",
      statusReasonCode: "turned_off",
      statusReasonDetail: null,
    });
    const body = JSON.stringify({ type: "order.created", data: { id: "ord_9" } });
    const ignored = await f.deliver(source.webhookUrl, signingSecret, body);
    expect(await f.json(ignored)).toMatchObject({ status: "ignored" });
    const { deliveries } = await f.json(
      await f.app.request(`${f.sources}/${source.id}/deliveries`, { headers: f.owner.headers }),
    );
    expect(deliveries[0]).toMatchObject({ status: "ignored", reason: "The source is turned off" });
    const blocked = await f.app.request(
      `${f.sources}/${source.id}/deliveries/${deliveries[0].id}/replay`,
      { method: "POST", headers: f.owner.headers },
    );
    expect(blocked.status).toBe(409);
    await f.app.request(`${f.sources}/${source.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ status: "active" }),
    });
    const replayed = await f.app.request(
      `${f.sources}/${source.id}/deliveries/${deliveries[0].id}/replay`,
      { method: "POST", headers: f.owner.headers },
    );
    expect((await f.json(replayed)).delivery).toMatchObject({ status: "accepted" });

    // A run-once automation can't also repeat on a schedule.
    const repeating = await f.app.request(`${f.tasks}/${automation.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ schedule: { type: "interval", everySeconds: 3600 } }),
    });
    expect(repeating.status).toBe(422);
  });

  test("pasted Linear secrets verify Linear's signature", async () => {
    const f = await fixture({ enabled: true });
    const linearSecret = "lin_wh_0123456789abcdef";
    // Linear shows its secret only after it has the URL: the source waits for it.
    const waiting = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ kind: "webhook", adapter: "linear", name: "Linear (setup)" }),
    });
    expect(waiting.status).toBe(201);
    const pending = (await f.json(waiting)).source;
    // `linear` is the older name for a custom webhook with Linear's preset.
    expect(pending).toMatchObject({
      adapter: "custom",
      format: { preset: "linear", signature: { scheme: "hmac_sha256" } },
      status: "blocked",
      visibility: "private",
      awaitingSigningSecret: true,
    });
    expect(pending.statusReason).toContain("Paste the signing secret Linear shows");
    expect(pending).toMatchObject({
      statusReasonCode: "awaiting_secret",
      statusReasonDetail: null,
    });
    const early = await f.app.request(new URL(pending.webhookUrl).pathname, {
      method: "POST",
      headers: { "content-type": "application/json", "linear-event": "Issue" },
      body: JSON.stringify({ action: "create", type: "Issue" }),
    });
    expect(early.status).not.toBe(200);
    const { deliveries } = await f.json(
      await f.app.request(`${f.sources}/${pending.id}/deliveries`, { headers: f.owner.headers }),
    );
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]).toMatchObject({ status: "rejected", bodyRetained: false });
    expect(deliveries[0].reason).toContain("No signing secret yet");
    const turnedOn = await f.app.request(`${f.sources}/${pending.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ status: "active" }),
    });
    expect(turnedOn.status).toBe(422);
    const pasted = await f.app.request(`${f.sources}/${pending.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ signingSecret: linearSecret }),
    });
    expect(pasted.status).toBe(200);
    expect(await f.json(pasted)).toMatchObject({
      status: "active",
      statusReason: null,
      statusReasonCode: null,
      awaitingSigningSecret: false,
    });

    const created = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({
        kind: "webhook",
        adapter: "linear",
        name: "Linear",
        visibility: "workspace",
        signingSecret: linearSecret,
      }),
    });
    expect(created.status).toBe(201);
    const { source, signingSecret } = await f.json(created);
    expect(signingSecret).toBeUndefined();
    // A shared source is visible to other members, who can use but not change it.
    expect(
      (await f.app.request(`${f.sources}/${source.id}`, { headers: f.other.headers })).status,
    ).toBe(200);
    expect(
      (
        await f.app.request(`${f.sources}/${source.id}/rotate-secret`, {
          method: "POST",
          headers: f.other.headers,
        })
      ).status,
    ).toBe(403);
    const body = JSON.stringify({
      action: "create",
      type: "Issue",
      createdAt: new Date().toISOString(),
      webhookTimestamp: Date.now(),
      url: "https://linear.app/acme/issue/ENG-42",
      actor: { type: "user", name: "Ada" },
      data: { identifier: "ENG-42", title: "Checkout is slow", team: { key: "ENG" } },
    });
    const delivered = await f.app.request(new URL(source.webhookUrl).pathname, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "linear-delivery": crypto.randomUUID(),
        "linear-event": "Issue",
        "linear-signature": createHmac("sha256", linearSecret).update(body).digest("hex"),
      },
      body,
    });
    expect(delivered.status).toBe(200);
    const { events } = await f.json(
      await f.app.request(`${f.sources}/${source.id}/events`, { headers: f.other.headers }),
    );
    expect(events[0]).toMatchObject({
      type: "Issue.create",
      subject: "ENG-42",
      summary: "Checkout is slow",
      actor: { kind: "person", name: "Ada" },
    });
  });

  test("a custom webhook reads any app's deliveries as its format says; each event in a list arrives", async () => {
    const f = await fixture({ enabled: true });
    const tailscaleSecret = "tskey-webhook-0123456789abcdef";
    // Tailscale's preset: a `t=…,v1=…` signature over `<t>.<body>`, and a JSON
    // list of events whose type, time and details sit at these paths.
    const format = {
      preset: "tailscale",
      signature: { scheme: "timestamped_hmac_sha256", header: "Tailscale-Webhook-Signature" },
      batch: {},
      type: { path: "type" },
      occurredAt: "timestamp",
      summary: "message",
      subject: "data.deviceName",
      url: "data.url",
      actor: "data.actor",
    };
    // Only a custom webhook takes a format, and it needs one.
    for (const body of [
      { kind: "webhook", adapter: "custom", name: "No format" },
      { kind: "webhook", adapter: "linear", name: "Linear", format },
    ]) {
      const refused = await f.app.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify(body),
      });
      expect(refused.status).toBe(400);
    }
    const waiting = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ kind: "webhook", adapter: "custom", name: "Tailnet", format }),
    });
    expect(waiting.status).toBe(201);
    const pending = (await f.json(waiting)).source;
    expect(pending).toMatchObject({
      adapter: "custom",
      status: "blocked",
      awaitingSigningSecret: true,
      format: {
        preset: "tailscale",
        signature: { scheme: "timestamped_hmac_sha256", toleranceSeconds: 300 },
      },
    });
    expect(pending.statusReason).toContain("Paste the signing secret Tailscale shows");
    // The preset names the app's documented event types before any arrive.
    const presetTypes = await f.json(
      await f.app.request(`${f.sources}/${pending.id}/event-types`, { headers: f.owner.headers }),
    );
    expect(presetTypes.eventTypes.map((entry: any) => entry.type)).toContain("nodeNeedsApproval");
    const pasted = await f.app.request(`${f.sources}/${pending.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ signingSecret: tailscaleSecret }),
    });
    expect(pasted.status).toBe(200);
    expect(await f.json(pasted)).toMatchObject({ status: "active", awaitingSigningSecret: false });
    // A Standard Webhooks format can't be set over a secret that could never verify it.
    const mismatched = await f.app.request(`${f.sources}/${pending.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ format: { ...format, signature: { scheme: "standard_webhooks" } } }),
    });
    expect(mismatched.status).toBe(422);

    const now = new Date().toISOString();
    const body = JSON.stringify([
      {
        timestamp: now,
        version: 1,
        type: "nodeNeedsApproval",
        tailnet: "example.com",
        message: "Node laptop.example.ts.net needs approval",
        data: {
          nodeID: "nAbC123",
          deviceName: "laptop.example.ts.net",
          managedBy: "ada@example.com",
          actor: "ada@example.com",
          url: "https://login.tailscale.com/admin/machines/100.64.0.7",
        },
      },
      {
        timestamp: now,
        version: 1,
        type: "policyUpdate",
        tailnet: "example.com",
        message: "Tailnet policy file updated",
        data: { actor: "bo@example.com", url: "https://login.tailscale.com/admin/acls" },
      },
    ]);
    const signature = (secret: string) => {
      const t = Math.floor(Date.now() / 1000);
      return `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
    };
    const path = new URL(pending.webhookUrl).pathname;
    const forged = await f.app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "tailscale-webhook-signature": signature("tskey-webhook-someone-else"),
      },
      body,
    });
    expect(forged.status).toBe(401);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      // Tailscale retries with the same body; the second is a duplicate.
      const delivered = await f.app.request(path, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "tailscale-webhook-signature": signature(tailscaleSecret),
        },
        body,
      });
      expect(delivered.status).toBe(200);
    }
    const { events } = await f.json(
      await f.app.request(`${f.sources}/${pending.id}/events`, { headers: f.owner.headers }),
    );
    expect(events).toHaveLength(2);
    expect(
      events.find((event: { type: string }) => event.type === "nodeNeedsApproval"),
    ).toMatchObject({
      subject: "laptop.example.ts.net",
      summary: "Node laptop.example.ts.net needs approval",
      url: "https://login.tailscale.com/admin/machines/100.64.0.7",
      actor: { kind: "unknown", name: "ada@example.com" },
    });
    expect(events.find((event: { type: string }) => event.type === "policyUpdate")).toMatchObject({
      summary: "Tailnet policy file updated",
      actor: { kind: "unknown", name: "bo@example.com" },
    });

    // The format can change: here to an app that signs the body with a plain
    // HMAC and names the event type in a header.
    const reformatted = await f.app.request(`${f.sources}/${pending.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({
        format: {
          signature: { scheme: "hmac_sha256", header: "X-Hub-Signature-256", prefix: "sha256=" },
          type: { header: "X-Event" },
          deliveryId: { header: "X-Delivery" },
          summary: "title",
        },
      }),
    });
    expect(reformatted.status).toBe(200);
    expect((await f.json(reformatted)).format).toMatchObject({
      signature: { scheme: "hmac_sha256", encoding: "hex", prefix: "sha256=" },
    });
    const single = JSON.stringify({ title: "Build 12 passed" });
    const hmacDelivery = await f.app.request(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-event": "build.passed",
        "x-delivery": "d-1",
        "x-hub-signature-256": `sha256=${createHmac("sha256", tailscaleSecret).update(single).digest("hex")}`,
      },
      body: single,
    });
    expect(hmacDelivery.status).toBe(200);
    const after = await f.json(
      await f.app.request(`${f.sources}/${pending.id}/events`, { headers: f.owner.headers }),
    );
    expect(
      after.events.find((event: { type: string }) => event.type === "build.passed"),
    ).toMatchObject({ summary: "Build 12 passed" });
  });

  test("an alert webhook keeps each firing episode once: a resend is skipped, a resolve and a re-fire arrive", async () => {
    const f = await fixture({ enabled: true });
    const secret = randomBytes(24).toString("hex");
    // Alertmanager can't sign, but sends a bearer token, and resends a group
    // on every repeat interval and whenever an alert joins or leaves it. The
    // id joins status, fingerprint and start time: one firing episode.
    const created = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({
        kind: "webhook",
        adapter: "custom",
        name: "Alerts",
        signingSecret: secret,
        format: {
          signature: { scheme: "token", header: "Authorization", prefix: "Bearer " },
          batch: { path: "alerts" },
          type: { path: "status" },
          eventId: {
            parts: [{ path: "status" }, { path: "fingerprint" }, { path: "startsAt" }],
            separator: "|",
          },
          subject: "labels.alertname",
          summary: "annotations.summary",
        },
      }),
    });
    expect(created.status).toBe(201);
    const source = (await f.json(created)).source;
    expect(source).toMatchObject({
      status: "active",
      format: { eventId: { separator: "|" } },
    });
    const path = new URL(source.webhookUrl).pathname;
    const alert = (name: string, status: string, startsAt: string, fingerprint?: string) => ({
      status,
      labels: { alertname: name, severity: "critical" },
      annotations: { summary: `${name} is ${status}` },
      startsAt,
      ...(fingerprint ? { fingerprint } : {}),
    });
    const send = async (receiver: string, alerts: unknown[], token = secret) =>
      await f.app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify({ version: "4", receiver, alerts }),
      });
    const events = async () =>
      (
        await f.json(
          await f.app.request(`${f.sources}/${source.id}/events`, { headers: f.owner.headers }),
        )
      ).events.map((event: { type: string; summary: string }) => `${event.type} ${event.summary}`);

    const first = "2026-10-26T18:00:00.000Z";
    expect(
      (await send("oncall", [alert("DiskFull", "firing", first, "fp1")], "x".repeat(48))).status,
    ).toBe(401);
    expect((await send("oncall", [alert("DiskFull", "firing", first, "fp1")])).status).toBe(200);
    // The group again, now with a second alert: only the new one arrives.
    expect(
      (
        await send("oncall", [
          alert("DiskFull", "firing", first, "fp1"),
          alert("HighLatency", "firing", first, "fp2"),
        ])
      ).status,
    ).toBe(200);
    // The first resolves, then fires again later: both are new.
    expect((await send("oncall", [alert("DiskFull", "resolved", first, "fp1")])).status).toBe(200);
    const again = "2026-10-26T19:30:00.000Z";
    expect((await send("oncall", [alert("DiskFull", "firing", again, "fp1")])).status).toBe(200);
    // An alert without a fingerprint has no id, so each delivery of it arrives.
    expect((await send("oncall", [alert("Unlabelled", "firing", first)])).status).toBe(200);
    expect((await send("pager", [alert("Unlabelled", "firing", first)])).status).toBe(200);

    expect((await events()).sort()).toEqual(
      [
        "firing DiskFull is firing",
        "firing HighLatency is firing",
        "resolved DiskFull is resolved",
        "firing DiskFull is firing",
        "firing Unlabelled is firing",
        "firing Unlabelled is firing",
      ].sort(),
    );
  });

  test("an Azure Monitor source reads common alert schema alerts sent to its address with the secret: fired and resolved arrive once each", async () => {
    const f = await fixture({ enabled: true });
    // Created as Add a source and the SDK do: a custom webhook with the preset's format.
    const created = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({
        kind: "webhook",
        adapter: "custom",
        name: "Production alerts",
        format: WEBHOOK_FORMAT_PRESETS["azure-monitor"],
      }),
    });
    expect(created.status).toBe(201);
    const pending = (await f.json(created)).source;
    expect(pending).toMatchObject({
      adapter: "custom",
      status: "blocked",
      statusReasonCode: "awaiting_secret",
      awaitingSigningSecret: true,
      format: {
        preset: "azure-monitor",
        signature: { scheme: "url_token", parameter: "token" },
        type: { path: "data.essentials.monitorCondition" },
      },
    });
    expect(pending.statusReason).toContain("the address you give Azure Monitor");
    // The preset names Azure Monitor's two event types before any arrive.
    const presetTypes = await f.json(
      await f.app.request(`${f.sources}/${pending.id}/event-types`, { headers: f.owner.headers }),
    );
    expect(presetTypes.eventTypes.map((entry: any) => entry.type)).toEqual(["Fired", "Resolved"]);
    expect(presetTypes.eventTypes[0].fields.map((entry: any) => entry.field)).toContain(
      "data.data.essentials.severity",
    );

    const path = new URL(pending.webhookUrl).pathname;
    const send = async (alert: unknown, query: string) =>
      await f.app.request(`${path}${query}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: typeof alert === "string" ? alert : JSON.stringify(alert),
      });
    // The secret travels in the address, so it must be long and need no escaping there.
    for (const signingSecret of ["short-secret", "has spaces and symbols ?&= in it"]) {
      const refused = await f.app.request(`${f.sources}/${pending.id}`, {
        method: "PATCH",
        headers: f.owner.headers,
        body: JSON.stringify({ signingSecret }),
      });
      expect(refused.status).toBe(422);
    }
    const secret = randomBytes(24).toString("hex");
    // Until the secret is set nothing is accepted, even with the right one.
    const fired = azureMonitorAlerts.metricFired;
    expect((await send(fired, `?token=${secret}`)).status).not.toBe(200);
    const pasted = await f.app.request(`${f.sources}/${pending.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ signingSecret: secret }),
    });
    expect(pasted.status).toBe(200);
    expect(await f.json(pasted)).toMatchObject({ status: "active", awaitingSigningSecret: false });

    const automation = await f.createAutomation(f.owner.headers, {
      triggers: [
        {
          sourceId: pending.id,
          eventTypes: ["Fired"],
          conditions: [
            { field: "data.data.essentials.severity", op: "in", value: ["Sev3", "Sev4"] },
          ],
        },
      ],
    });
    expect(automation.status).toBe(201);

    // A wrong, missing or misplaced secret is refused before the body is read.
    expect((await send(fired, `?token=${"x".repeat(48)}`)).status).toBe(401);
    expect((await send(fired, "")).status).toBe(401);
    expect((await send(fired, `?key=${secret}`)).status).toBe(401);
    const inHeader = await f.app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${secret}` },
      body: JSON.stringify(fired),
    });
    expect(inHeader.status).toBe(401);

    // Microsoft's sample alert, as it fires and then as documented, resolved.
    const resolved = azureMonitorAlerts.metricResolved;
    const { resolvedDateTime: _resolvedAt, ...firingEssentials } = resolved.data.essentials;
    const firing = {
      ...resolved,
      data: { ...resolved.data, essentials: { ...firingEssentials, monitorCondition: "Fired" } },
    };
    const accepted = await send(firing, `?token=${secret}`);
    expect(accepted.status).toBe(200);
    expect(await f.json(accepted)).toMatchObject({ status: "accepted" });
    // Azure retries a webhook it got no answer from: the same body is kept once.
    expect((await send(firing, `?token=${secret}`)).status).toBe(200);
    // The same notification in other bytes is still the same alert firing.
    expect((await send(JSON.stringify(firing, null, 2), `?token=${secret}`)).status).toBe(200);
    expect((await send(resolved, `?token=${secret}`)).status).toBe(200);
    expect((await send(azureMonitorAlerts.activityLogFired, `?token=${secret}`)).status).toBe(200);

    // A body that is not a common alert schema alert fails, saying why.
    const notJson = await send("alert fired", `?token=${secret}`);
    expect(notJson.status).toBe(400);
    expect((await f.json(notJson)).error).toBe("The body is not JSON");
    const olderSchema = await send(
      { schemaId: "AzureMonitorMetricAlert", data: { status: "Activated", context: {} } },
      `?token=${secret}`,
    );
    expect(olderSchema.status).toBe(400);
    expect((await f.json(olderSchema)).error).toBe(
      'An event has no "data.essentials.monitorCondition" for its type',
    );

    const { events } = await f.json(
      await f.app.request(`${f.sources}/${pending.id}/events`, { headers: f.owner.headers }),
    );
    const essentials = resolved.data.essentials;
    expect(
      events
        .map((event: { type: string; subject: string }) => `${event.type} ${event.subject}`)
        .sort(),
    ).toEqual(["Fired WCUS-R2-Gen2", "Fired test-activityLogAlertRule", "Resolved WCUS-R2-Gen2"]);
    const firedEvent = events.find(
      (event: { type: string; subject: string }) =>
        event.type === "Fired" && event.subject === essentials.alertRule,
    );
    expect(firedEvent).toMatchObject({
      sourceKind: "webhook",
      summary: essentials.alertRule,
      url: null,
      actor: { kind: "unknown", name: null },
      dataTruncated: false,
      data: {
        schemaId: "azureMonitorCommonAlertSchema",
        data: {
          essentials: {
            alertId: essentials.alertId,
            severity: "Sev3",
            monitorCondition: "Fired",
            alertTargetIDs: essentials.alertTargetIDs,
          },
          alertContext: resolved.data.alertContext,
        },
      },
    });
    expect(new Date(firedEvent.occurredAt).toISOString()).toBe("2019-03-22T13:58:24.371Z");
    const resolvedEvent = events.find((event: { type: string }) => event.type === "Resolved");
    expect(new Date(resolvedEvent.occurredAt).toISOString()).toBe("2019-03-22T14:03:16.224Z");
    expect(resolvedEvent.data.data.essentials.alertId).toBe(essentials.alertId);
    expect(
      events.find((event: { summary: string }) => event.summary === "Alert rule description"),
    ).toMatchObject({ type: "Fired", subject: "test-activityLogAlertRule" });

    // The log shows what became of each delivery; the secret is in none of it.
    const { deliveries } = await f.json(
      await f.app.request(`${f.sources}/${pending.id}/deliveries?limit=50`, {
        headers: f.owner.headers,
      }),
    );
    const byStatus = (status: string) =>
      deliveries.filter((delivery: { status: string }) => delivery.status === status);
    expect(
      byStatus("failed")
        .map((delivery: { reason: string }) => delivery.reason)
        .sort(),
    ).toEqual([
      'An event has no "data.essentials.monitorCondition" for its type',
      "The body is not JSON",
    ]);
    expect(byStatus("rejected").length).toBeGreaterThanOrEqual(4);
    expect(
      byStatus("accepted").reduce(
        (sum: number, delivery: { duplicateCount: number }) => sum + delivery.duplicateCount,
        0,
      ),
    ).toBe(1);
    expect(
      byStatus("accepted").flatMap((delivery: { eventTypes: string[] }) => delivery.eventTypes),
    ).toContain("Resolved");
    expect(JSON.stringify({ deliveries, events })).not.toContain(secret);
  });

  test("an agent adds an Azure Monitor source by its preset and gets the address to give the action group", async () => {
    const f = await fixture({ enabled: true });
    const owner = await agent(f, f.owner.subjectId);
    const token = randomBytes(24).toString("hex");
    const created = await owner.call("event_sources_create_webhook", {
      name: "Azure alerts",
      preset: "azure-monitor",
      signingSecret: token,
    });
    expect(created).toEqual({
      source: {
        id: expect.any(String),
        name: "Azure alerts",
        kind: "webhook",
        preset: "azure-monitor",
        status: "active",
      },
      registerUrl: expect.stringMatching(
        /^https:\/\/opengeni\.example\/.+\/[0-9a-f-]+\?token=<secret>$/u,
      ),
      note: expect.stringContaining("same secret reference"),
    });
    expect(JSON.stringify(created)).not.toContain(token);
    const address = new URL((created.registerUrl as string).replace("<secret>", token));
    const delivered = await f.app.request(`${address.pathname}${address.search}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(azureMonitorAlerts.logV2Fired),
    });
    expect(delivered.status).toBe(200);
    const described = await owner.call("event_sources_list", {
      sourceId: created.source.id as string,
    });
    expect(described.source).toMatchObject({ preset: "azure-monitor" });
    expect(described.eventTypes.map((type: { type: string }) => type.type)).toEqual([
      "Fired",
      "Resolved",
    ]);
    expect(described.recentDeliveries[0]).toMatchObject({
      status: "accepted",
      eventTypes: ["Fired"],
    });
    expect(JSON.stringify(described)).not.toContain(token);
    // A preset this server does not know is refused by the tool's own schema.
    expect(
      await owner.call("event_sources_create_webhook", { name: "Other", preset: "azure_monitor" }),
    ).toEqual({ error: expect.any(String) });
    await owner.close();
  });

  test("a workspace-level caller's webhook belongs to the workspace: everyone uses it, admins and callers manage it", async () => {
    const f = await fixture({ enabled: true });
    // An organization API key acts for the workspace, not for a person.
    const created = await f.app.request(f.sources, {
      method: "POST",
      headers: f.service,
      body: JSON.stringify({ kind: "webhook", adapter: "standard", name: "Service orders" }),
    });
    expect(created.status).toBe(201);
    const { source, signingSecret } = await f.json(created);
    expect(signingSecret).toStartWith("whsec_");
    expect(source).toMatchObject({
      kind: "webhook",
      adapter: "standard",
      ownerSubjectId: null,
      visibility: "workspace",
      status: "active",
    });

    // A custom webhook may wait for its app's secret, also without an owner.
    const waiting = await f.app.request(f.sources, {
      method: "POST",
      headers: f.service,
      body: JSON.stringify({
        kind: "webhook",
        adapter: "custom",
        name: "Service alerts",
        format: { signature: { scheme: "url_token" }, type: { path: "event" } },
      }),
    });
    expect(waiting.status).toBe(201);
    expect((await f.json(waiting)).source).toMatchObject({
      ownerSubjectId: null,
      visibility: "workspace",
      status: "blocked",
      awaitingSigningSecret: true,
    });

    // Every member sees it and points automations at it.
    const listed = await f.json(await f.app.request(f.sources, { headers: f.other.headers }));
    expect(listed.sources.map((entry: any) => entry.id)).toContain(source.id);
    const automation = await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: source.id, eventTypes: ["order.created"] }],
    });
    expect(automation.status).toBe(201);
    const accepted = await f.deliver(
      source.webhookUrl,
      signingSecret,
      JSON.stringify({ type: "order.created", data: { id: "ord_1" } }),
    );
    expect(accepted.status).toBe(200);

    // A member who is not an admin uses it but can't change it, and it has no
    // owner to keep it private.
    const renamed = await f.app.request(`${f.sources}/${source.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ name: "Mine now" }),
    });
    expect(renamed.status).toBe(403);
    const hidden = await f.app.request(`${f.sources}/${source.id}`, {
      method: "PATCH",
      headers: f.service,
      body: JSON.stringify({ visibility: "private" }),
    });
    expect(hidden.status).toBe(422);
    const rename = await f.app.request(`${f.sources}/${source.id}`, {
      method: "PATCH",
      headers: f.service,
      body: JSON.stringify({ name: "Orders" }),
    });
    expect(rename.status).toBe(200);
    expect((await f.json(rename)).name).toBe("Orders");

    // The database keeps an ownerless webhook shared with the workspace.
    let refused: unknown;
    try {
      await shared.admin`update event_sources set visibility = 'private' where id = ${source.id}`;
    } catch (error) {
      refused = error;
    }
    expect(String((refused as Error | undefined)?.message)).toContain("event_sources_shape_chk");
  });

  test("a webhook create with an idempotency key makes one source, even from concurrent requests; only its maker sees the secret", async () => {
    const f = await fixture({ enabled: true });
    const create = async (headers: Record<string, string>, body: Record<string, unknown>) => {
      const response = await f.app.request(f.sources, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });
      return { status: response.status, body: await f.json(response) };
    };
    const standard = (key?: string) => ({
      kind: "webhook",
      adapter: "standard",
      name: "Linear issues",
      ...(key ? { idempotencyKey: key } : {}),
    });
    const alerts = (key: string) => ({
      kind: "webhook",
      adapter: "custom",
      name: "Alerts",
      format: { signature: { scheme: "url_token" }, type: { path: "event" } },
      idempotencyKey: key,
    });
    const rows = async (key: string) => {
      const ours = await shared.admin<{ id: string }[]>`
        select id from event_sources
        where workspace_id = ${f.workspace.id} and kind = 'webhook'
          and created_by_subject_id = ${f.owner.subjectId}
          and starts_with(external_key, ${`idempotency:${createHash("sha256").update(key).digest("hex")}:`})`;
      return ours.map((row) => row.id);
    };

    // Two dialogs, or a double press, send at once: one source, one secret.
    const key = `agent-setup:${crypto.randomUUID()}:linear`;
    const racing = await Promise.all(
      Array.from({ length: 6 }, () => create(f.owner.headers, standard(key))),
    );
    const made = racing.filter((entry) => entry.status === 201);
    expect(made).toHaveLength(1);
    expect(made[0]!.body.signingSecret).toStartWith("whsec_");
    const source = made[0]!.body.source;
    for (const entry of racing.filter((each) => each.status !== 201)) {
      expect(entry.status).toBe(200);
      expect(entry.body.signingSecret).toBeUndefined();
      expect(entry.body.source.id).toBe(source.id);
      expect(entry.body.source.webhookUrl).toBe(source.webhookUrl);
    }
    expect(await rows(key)).toEqual([source.id]);

    // Later repeats return it too; a padded key is the same key.
    const again = await create(f.owner.headers, standard(` ${key} `));
    expect(again.status).toBe(200);
    expect(again.body.signingSecret).toBeUndefined();
    expect(again.body.source).toMatchObject({ id: source.id, status: "active" });

    // Webhooks made on purpose stay separate: no key, another key, or another
    // person with the same key.
    const plain = [
      await create(f.owner.headers, standard()),
      await create(f.owner.headers, standard()),
    ];
    const otherKey = await create(f.owner.headers, standard(`${key}:2`));
    const otherPerson = await create(f.other.headers, standard(key));
    const separate = [...plain, otherKey, otherPerson];
    for (const entry of separate) {
      expect(entry.status).toBe(201);
      expect(entry.body.source.id).not.toBe(source.id);
      expect(entry.body.signingSecret).toStartWith("whsec_");
    }
    expect(otherPerson.body.source.ownerSubjectId).toBe(f.other.subjectId);
    expect(new Set(separate.map((entry) => entry.body.source.id)).size).toBe(4);

    // The same key asking for something else is a conflict, never a second
    // source: another kind of webhook, another name, or another visibility.
    for (const changed of [
      alerts(key),
      { ...standard(key), name: "Other name" },
      { ...standard(key), visibility: "workspace" },
    ]) {
      const refused = await create(f.owner.headers, changed);
      expect(refused.status).toBe(409);
      expect(refused.body.signingSecret).toBeUndefined();
    }
    expect(await rows(key)).toEqual([source.id]);

    // A custom webhook waiting for its app's secret is returned while it waits.
    const custom = await create(f.owner.headers, alerts(`${key}:custom`));
    expect(custom.status).toBe(201);
    const customAgain = await create(f.owner.headers, alerts(`${key}:custom`));
    expect(customAgain.status).toBe(200);
    expect(customAgain.body.source).toMatchObject({
      id: custom.body.source.id,
      status: "blocked",
    });
    // A repeat with a pasted secret the source doesn't hold is refused, not
    // dropped; the same secret repeats fine.
    const pasted = { ...alerts(`${key}:pasted`), signingSecret: "first-secret-value-0123456789" };
    const first = await create(f.owner.headers, pasted);
    expect(first.status).toBe(201);
    expect(first.body.signingSecret).toBeUndefined();
    const same = await create(f.owner.headers, pasted);
    expect(same.status).toBe(200);
    expect(same.body.source.id).toBe(first.body.source.id);
    const changed = await create(f.owner.headers, {
      ...pasted,
      signingSecret: "second-secret-value-0123456789",
    });
    expect(changed.status).toBe(409);
    expect(JSON.stringify(changed.body)).not.toContain("first-secret-value-0123456789");
    expect(
      (
        await create(f.owner.headers, {
          ...alerts(`${key}:custom`),
          signingSecret: "first-secret-value-0123456789",
        })
      ).status,
    ).toBe(409);
    // A rename since the first create stays; the repeat returns it as it is.
    const renamed = await f.app.request(`${f.sources}/${first.body.source.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ name: "Alerts (prod)" }),
    });
    expect(renamed.status).toBe(200);
    const afterRename = await create(f.owner.headers, pasted);
    expect(afterRename.status).toBe(200);
    expect(afterRename.body.source).toMatchObject({
      id: first.body.source.id,
      name: "Alerts (prod)",
    });

    // Once the person turns it off, or deletes it, the key makes a new one.
    const off = await f.app.request(`${f.sources}/${source.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ status: "disabled" }),
    });
    expect(off.status).toBe(200);
    const afterOff = await create(f.owner.headers, standard(key));
    expect(afterOff.status).toBe(201);
    expect(afterOff.body.signingSecret).toStartWith("whsec_");
    expect(afterOff.body.source.id).not.toBe(source.id);
    const removed = await f.app.request(`${f.sources}/${afterOff.body.source.id}`, {
      method: "DELETE",
      headers: f.owner.headers,
    });
    expect(removed.status).toBe(200);
    const afterDelete = await create(f.owner.headers, standard(key));
    expect(afterDelete.status).toBe(201);
    expect(afterDelete.body.signingSecret).toStartWith("whsec_");
    expect(new Set([source.id, afterOff.body.source.id, afterDelete.body.source.id]).size).toBe(3);

    // A workspace-level caller's repeat finds its ownerless source.
    const service = [
      await create(f.service, standard(`${key}:service`)),
      await create(f.service, standard(`${key}:service`)),
    ];
    expect(service.map((entry) => entry.status)).toEqual([201, 200]);
    expect(service[1]!.body.source).toMatchObject({
      id: service[0]!.body.source.id,
      ownerSubjectId: null,
      visibility: "workspace",
    });
    expect(service[1]!.body.signingSecret).toBeUndefined();

    // The older `linear` adapter name is the custom webhook with Linear's
    // preset, so either spelling repeats the same source.
    const legacy = await create(f.owner.headers, {
      kind: "webhook",
      adapter: "linear",
      name: "Linear",
      idempotencyKey: `${key}:legacy`,
    });
    expect(legacy.status).toBe(201);
    const current = await create(f.owner.headers, {
      kind: "webhook",
      adapter: "custom",
      name: "Linear",
      format: WEBHOOK_FORMAT_PRESETS.linear,
      idempotencyKey: `${key}:legacy`,
    });
    expect(current.status).toBe(200);
    expect(current.body.source.id).toBe(legacy.body.source.id);

    // Only webhooks take a key, and it can't be blank or long.
    expect((await create(f.owner.headers, { kind: "github", idempotencyKey: key })).status).toBe(
      400,
    );
    expect((await create(f.owner.headers, standard("   "))).status).toBe(400);
    expect((await create(f.owner.headers, standard("k".repeat(201)))).status).toBe(400);
  });

  test("an idle dispatch pump starts an automation when its events settle, no later than the old 2 s poll", async () => {
    const f = await fixture({ enabled: true });
    const created = await f.json(
      await f.app.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify({ kind: "webhook", adapter: "standard", name: "Latency" }),
      }),
    );
    const { source, signingSecret } = created;
    const automation = await f.json(
      await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId: source.id, eventTypes: ["order.created"] }],
      }),
    );
    // Its own client, which LISTENs for the database's hints.
    const listened = createDb(shared.appUrl, { notificationDatabaseUrl: shared.appUrl });
    const hints = sessionListChangesFor(listened.db)!;
    let connected = false;
    const release = hints.subscribeQueueWakes!((event) => {
      if (event.type !== "wake") connected = event.type === "connected";
    });
    await waitFor(() => connected, { timeoutMs: 10_000 });
    const starts: number[] = [];
    let failNext = false;
    const stop = startEventTriggerDispatchPump({
      db: listened.db,
      settings: f.settings,
      bus: f.bus,
      startRun: async (occurrence) => {
        if (occurrence.taskId !== automation.id) return;
        starts.push(Date.now());
        if (failNext) {
          failNext = false;
          throw new Error("worker unavailable");
        }
      },
    });
    const late: Record<string, number> = {};
    const send = async (id: string) => {
      const body = JSON.stringify({ type: "order.created", data: { id } });
      const sentAt = Date.now();
      expect((await f.deliver(source.webhookUrl, signingSecret, body, id)).status).toBe(200);
      return sentAt;
    };
    try {
      // Idle for a while first: the pump has backed off.
      await Bun.sleep(6_000);
      let sentAt = await send("msg_latency_1");
      await waitFor(() => starts.length >= 1, { timeoutMs: 15_000, intervalMs: 5 });
      late["matched event"] = starts[0]! - (sentAt + EVENT_DISPATCH_SETTLE_MS);

      // A start that fails is retried at its retry time.
      await Bun.sleep(5_000);
      failNext = true;
      sentAt = await send("msg_latency_2");
      await waitFor(() => starts.length >= 2, { timeoutMs: 15_000, intervalMs: 5 });
      late["second event"] = starts[1]! - (sentAt + EVENT_DISPATCH_SETTLE_MS);
      let retryDue = 0;
      await waitFor(
        async () => {
          const [row] = await shared.admin<{ due: Date | null }[]>`
            select dispatch_due_at as due from scheduled_task_event_settings
            where task_id = ${automation.id}`;
          retryDue = row?.due?.getTime() ?? 0;
          return retryDue > starts[1]!;
        },
        { timeoutMs: 5_000, intervalMs: 20 },
      );
      await waitFor(() => starts.length >= 3, { timeoutMs: 30_000, intervalMs: 5 });
      late["start retry"] = starts[2]! - retryDue;
    } finally {
      await stop();
      release();
      await listened.close();
    }
    console.info("Automation event lateness after its due time (ms):", late);
    for (const [kind, ms] of Object.entries(late)) {
      // The old poll started it up to 2 s after it was due.
      expect({ kind, ok: ms < 1_000 }).toEqual({ kind, ok: true });
    }
  }, 90_000);

  test("a dispatch that throws is reported as failed, so the idle pump retries at its interval", async () => {
    const f = await fixture({ enabled: true });
    const created = await f.json(
      await f.app.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify({ kind: "webhook", adapter: "standard", name: "Failing dispatch" }),
      }),
    );
    const { source, signingSecret } = created;
    const automation = await f.json(
      await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId: source.id, eventTypes: ["order.created"] }],
      }),
    );
    const body = JSON.stringify({ type: "order.created", data: { id: "ord_fail" } });
    expect((await f.deliver(source.webhookUrl, signingSecret, body)).status).toBe(200);
    await makeDue(f.workspace.id);
    // The claim's transaction fails (a lock timeout, a brief database fault)
    // and rolls back: the task stays due, and no hint announces it.
    const failing = new Proxy(db.db, {
      get(target, property, receiver) {
        if (property === "transaction") {
          return async () => {
            throw new Error("canceling statement due to lock timeout");
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
    const started: EventOccurrenceToStart[] = [];
    const deps = {
      settings: f.settings,
      bus: f.bus,
      startRun: async (occurrence: EventOccurrenceToStart) => {
        if (occurrence.taskId === automation.id) started.push(occurrence);
      },
    };
    const outcome = await dispatchDueEventTriggers({ ...deps, db: failing });
    expect(outcome.due).toBeGreaterThanOrEqual(1);
    expect(outcome.failed).toBe(outcome.due);
    expect(started).toHaveLength(0);
    const [row] = await shared.admin<{ due: Date | null }[]>`
      select dispatch_due_at as due from scheduled_task_event_settings where task_id = ${automation.id}`;
    expect(row!.due!.getTime()).toBeLessThanOrEqual(Date.now());
    // Once the database answers again the same task starts.
    const recovered = await dispatchDueEventTriggers({ ...deps, db: db.db });
    expect(recovered.failed).toBe(0);
    expect(started).toHaveLength(1);
  }, 60_000);

  test("an automation being edited doesn't hold up another workspace's runs, and starts soon after", async () => {
    const armed = async (name: string) => {
      const f = await fixture({ enabled: true });
      const { source, signingSecret } = await f.json(
        await f.app.request(f.sources, {
          method: "POST",
          headers: f.owner.headers,
          body: JSON.stringify({ kind: "webhook", adapter: "standard", name }),
        }),
      );
      const automation = await f.json(
        await f.createAutomation(f.owner.headers, {
          triggers: [{ sourceId: source.id, eventTypes: ["order.created"] }],
        }),
      );
      const body = JSON.stringify({ type: "order.created", data: { id: name } });
      expect((await f.deliver(source.webhookUrl, signingSecret, body)).status).toBe(200);
      return { f, automation };
    };
    const edited = await armed("edited");
    const other = await armed("other");
    // The edited automation is first in line.
    await shared.admin`update scheduled_task_event_settings
      set dispatch_due_at = now() - interval '1 minute' where task_id = ${edited.automation.id}`;
    await shared.admin`update scheduled_task_event_settings
      set dispatch_due_at = now() where task_id = ${other.automation.id}`;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const editHolds = new Promise<void>((resolve) => (locked = resolve));
    const edit = shared.admin.begin(async (tx) => {
      await tx`select id from scheduled_tasks where id = ${edited.automation.id} for update`;
      locked();
      await released;
    });
    await editHolds;
    // Its own client, which LISTENs for hints, so an idle pump backs off.
    const listened = createDb(shared.appUrl, { notificationDatabaseUrl: shared.appUrl });
    let connected = false;
    const unsubscribe = sessionListChangesFor(listened.db)!.subscribeQueueWakes!((event) => {
      if (event.type !== "wake") connected = event.type === "connected";
    });
    await waitFor(() => connected, { timeoutMs: 10_000 });
    const started = new Set<string>();
    const stop = startEventTriggerDispatchPump({
      db: listened.db,
      settings: edited.f.settings,
      bus: edited.f.bus,
      startRun: async (occurrence) => {
        started.add(occurrence.taskId);
      },
    });
    try {
      await waitFor(() => started.has(other.automation.id), { timeoutMs: 5_000, intervalMs: 20 });
      // Long enough for a pump that found nothing to back off past the wait below.
      await Bun.sleep(5_000);
      expect(started.has(edited.automation.id)).toBe(false);
      release();
      await edit;
      await waitFor(() => started.has(edited.automation.id), { timeoutMs: 4_000, intervalMs: 20 });
    } finally {
      release();
      await edit;
      await stop();
      unsubscribe();
      await listened.close();
    }
  }, 60_000);
});

describe("agent tools", () => {
  test("the tools and the events field exist only where event triggers run and the session selects them", async () => {
    const on = await fixture({ enabled: true });
    const cases = [
      { f: await fixture({ enabled: false }), metadata: {}, enabled: false },
      { f: on, metadata: {}, enabled: true },
      {
        f: on,
        metadata: {
          sessionId: crypto.randomUUID(),
          firstPartyMcpTools: ["scheduled_tasks_create", "scheduled_tasks_update"],
        },
        enabled: false,
      },
    ];
    for (const { f, metadata, enabled } of cases) {
      const { client, close } = await agent(f, f.owner.subjectId, metadata);
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      const create = tools.find((tool) => tool.name === "scheduled_tasks_create")!;
      const update = tools.find((tool) => tool.name === "scheduled_tasks_update")!;
      expect(names.includes("event_sources_list")).toBe(enabled);
      expect(names.includes("events_get")).toBe(enabled);
      expect(names.includes("event_sources_create_webhook")).toBe(enabled);
      expect("events" in (create.inputSchema.properties ?? {})).toBe(enabled);
      expect("events" in (update.inputSchema.properties ?? {})).toBe(enabled);
      expect(create.inputSchema.required?.includes("schedule") ?? false).toBe(!enabled);
      expect(create.description?.includes("event_sources_list")).toBe(enabled);
      await close();
    }
    // Adding and changing sources needs scheduled_tasks:manage.
    const runner = await agent(on, on.owner.subjectId, {}, ["scheduled_tasks:run"]);
    const runnerTools = (await runner.client.listTools()).tools.map((tool) => tool.name);
    expect(runnerTools).toContain("event_sources_list");
    for (const name of [
      "event_sources_create_webhook",
      "event_sources_update",
      "event_sources_delete",
    ]) {
      expect(runnerTools).not.toContain(name);
    }
    await runner.close();
  });

  test("an agent adds any app's webhook, checks what arrived, and changes or removes it", async () => {
    const f = await fixture({ enabled: true });
    const owner = await agent(f, f.owner.subjectId);
    const send = async (address: string, body: unknown) => {
      const url = new URL(address);
      return await f.app.request(`${url.pathname}${url.search}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    };

    expect(await owner.call("event_sources_create_webhook", { name: "Watcher" })).toEqual({
      error: expect.stringContaining("Pass either preset or format"),
    });
    expect(
      await owner.call("event_sources_create_webhook", {
        name: "Watcher",
        format: { signature: { scheme: "rot13" }, type: { path: "event" } },
      }),
    ).toEqual({ error: expect.stringContaining("The format is not valid") });

    // An app that can't sign: the secret travels in the address it posts to.
    const format = {
      signature: { scheme: "url_token" },
      type: { path: "event" },
      eventId: "id",
      summary: ["title", "message"],
    };
    expect(
      await owner.call("event_sources_create_webhook", {
        name: "Page watcher",
        format,
        signingSecret: "short-secret",
      }),
    ).toEqual({ error: expect.stringContaining("at least 24 letters") });
    // A reference that reached the tool unresolved is never stored as the secret.
    const brace = "{";
    expect(
      await owner.call("event_sources_create_webhook", {
        name: "Page watcher",
        format,
        signingSecret: `${brace}${brace}secret:Apps/page-watcher}}`,
      }),
    ).toEqual({ error: expect.stringContaining("still a secret reference") });
    const token = randomBytes(24).toString("hex");
    const created = await owner.call("event_sources_create_webhook", {
      name: "Page watcher",
      format,
      signingSecret: token,
    });
    expect(created).toEqual({
      source: {
        id: expect.any(String),
        name: "Page watcher",
        kind: "webhook",
        status: "active",
      },
      registerUrl: expect.stringMatching(
        /^https:\/\/opengeni\.example\/.+\/[0-9a-f-]+\?token=<secret>$/u,
      ),
      note: expect.stringContaining("same secret reference"),
    });
    expect(JSON.stringify(created)).not.toContain(token);
    const sourceId = created.source.id as string;
    const address = created.registerUrl.replace("<secret>", token) as string;

    const change = { event: "page.changed", id: "chg_1", message: "Prices changed" };
    expect((await send(address, change)).status).toBe(200);
    expect((await send(address.replace(token, "x".repeat(48)), change)).status).toBe(401);
    expect((await send(address.replace(/\?.*$/u, ""), change)).status).toBe(401);

    const described = await owner.call("event_sources_list", { sourceId });
    expect(described.source).toMatchObject({
      id: sourceId,
      webhookUrl: address.replace(/\?.*$/u, ""),
      format: { signature: { scheme: "url_token", parameter: "token" } },
    });
    expect(JSON.stringify(described)).not.toContain(token);
    expect(described.eventTypes.map((type: { type: string }) => type.type)).toEqual([
      "page.changed",
    ]);
    expect(described.recentDeliveries).toHaveLength(3);
    expect(
      described.recentDeliveries.find(
        (delivery: { status: string }) => delivery.status === "accepted",
      ),
    ).toMatchObject({ eventTypes: ["page.changed"] });
    expect(
      described.recentDeliveries.filter(
        (delivery: { status: string }) => delivery.status === "rejected",
      ),
    ).toHaveLength(2);

    // Another member neither sees nor changes the owner's private source.
    const other = await agent(f, f.other.subjectId);
    expect(await other.call("event_sources_update", { sourceId, name: "Mine" })).toEqual({
      error: expect.stringContaining("Event source not found"),
    });
    expect(await other.call("event_sources_delete", { sourceId })).toEqual({
      error: expect.stringContaining("Event source not found"),
    });

    // A format change is checked like a new one, and against the kept secret.
    expect(
      await owner.call("event_sources_update", { sourceId, format: { type: { path: "event" } } }),
    ).toEqual({ error: expect.stringContaining("The format is not valid") });
    expect(
      await owner.call("event_sources_update", {
        sourceId,
        format: { ...format, signature: { scheme: "url_token", parameter: "key" } },
        visibility: "workspace",
      }),
    ).toMatchObject({
      source: { id: sourceId, status: "active" },
      registerUrl: expect.stringMatching(/\?key=<secret>$/u),
    });
    expect((await send(address.replace("?token=", "?key="), change)).status).toBe(200);

    // A preset fills the format in; without its secret the source waits.
    const linear = await owner.call("event_sources_create_webhook", {
      name: "Linear",
      preset: "linear",
    });
    expect(linear).toMatchObject({
      source: {
        preset: "linear",
        status: "blocked",
        statusReason: expect.stringContaining("Linear"),
      },
      registerUrl: expect.stringMatching(/^https:\/\/opengeni\.example\//u),
    });
    expect(
      await owner.call("event_sources_update", {
        sourceId: linear.source.id,
        signingSecret: "lin_wh_0123456789abcdef",
      }),
    ).toMatchObject({ source: { preset: "linear", status: "active" } });
    expect(
      (await owner.call("event_sources_list", { sourceId: linear.source.id })).eventTypes.map(
        (type: { type: string }) => type.type,
      ),
    ).toContain("Issue.create");

    expect(await owner.call("event_sources_delete", { sourceId })).toEqual({ deleted: sourceId });
    expect(
      (await owner.call("event_sources_list", {})).sources.map(
        (source: { id: string }) => source.id,
      ),
    ).toEqual([linear.source.id]);
    await Promise.all([owner.close(), other.close()]);
  });

  test("an outside agent that sets a webhook's secret or format makes its deliveries API use; an agent in an app chat does not", async () => {
    const f = await fixture({ enabled: true });
    const holder = async (sourceId: string) => {
      const [row] = await shared.admin<{ holder: string | null }[]>`
        select secret_billing_origin as holder from event_sources where id = ${sourceId}::uuid`;
      return row?.holder;
    };
    // An agent in a chat the person started in the app, and an outside
    // agent signed in over MCP OAuth.
    const chat = await agent(f, f.owner.subjectId);
    const inApp = (name: string, args: Record<string, unknown>) =>
      withBillingOriginOverride("app", () => chat.call(name, args));
    const outside = await agent(f, f.owner.subjectId, { mcpOAuth: true });
    const format = { signature: { scheme: "url_token" }, type: { path: "event" } };
    const token = () => randomBytes(24).toString("hex");

    const own = await inApp("event_sources_create_webhook", {
      name: "Page watcher",
      format,
      signingSecret: token(),
    });
    const sourceId = own.source.id as string;
    await inApp("event_sources_update", { sourceId, signingSecret: token() });
    await inApp("event_sources_update", { sourceId, format: { ...format, eventId: "id" } });
    // Renaming touches neither the secret nor the format.
    await outside.call("event_sources_update", { sourceId, name: "Prices" });
    expect(await holder(sourceId)).toBeNull();

    // The format says how deliveries are verified and read.
    expect(
      await outside.call("event_sources_update", {
        sourceId,
        format: { ...format, signature: { scheme: "url_token", parameter: "key" } },
      }),
    ).toMatchObject({ source: { id: sourceId, status: "active" } });
    expect(await holder(sourceId)).toBe("api");

    const second = await inApp("event_sources_create_webhook", {
      name: "Linear",
      preset: "linear",
    });
    await outside.call("event_sources_update", {
      sourceId: second.source.id,
      signingSecret: "lin_wh_0123456789abcdef",
    });
    expect(await holder(second.source.id)).toBe("api");

    // Creating one: with its secret, or a preset whose secret comes later.
    const created = await outside.call("event_sources_create_webhook", {
      name: "Outside watcher",
      format,
      signingSecret: token(),
    });
    const preset = await outside.call("event_sources_create_webhook", {
      name: "Sentry",
      preset: "sentry",
    });
    expect(await holder(created.source.id)).toBe("api");
    expect(await holder(preset.source.id)).toBe("api");
    await Promise.all([chat.close(), outside.close()]);
  });

  test("an agent finds a source, sets up a trigger without a schedule, and reads what a run carried", async () => {
    const f = await fixture({ enabled: true });
    const { source, signingSecret } = await f.json(
      await f.app.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify({ kind: "webhook", adapter: "standard", name: "Orders" }),
      }),
    );
    expect(
      (
        await f.deliver(
          source.webhookUrl,
          signingSecret,
          JSON.stringify({ type: "order.created", data: { id: "ord_0", total: 1 } }),
        )
      ).status,
    ).toBe(200);
    const owner = await agent(f, f.owner.subjectId);

    expect(await owner.call("event_sources_list", {})).toEqual({
      sources: [
        {
          id: source.id,
          name: "Orders",
          kind: "webhook",
          adapter: "standard",
          status: "active",
          lastEventAt: expect.any(String),
        },
      ],
      // This workspace's own events need no setting up.
      readyToAdd: [{ id: "workspace", name: "This workspace", kind: "workspace" }],
    });
    const described = await owner.call("event_sources_list", { sourceId: source.id });
    expect(described.eventTypes.map((type: { type: string }) => type.type)).toEqual([
      "order.created",
    ]);

    expect(
      await owner.call("scheduled_tasks_create", { name: "Orders", ...separateAgent }),
    ).toEqual({ error: expect.stringContaining("Add a schedule, or event triggers") });
    const created = await owner.call("scheduled_tasks_create", {
      name: "New orders",
      ...separateAgent,
      events: {
        triggers: [
          {
            sourceId: source.id,
            eventTypes: ["order.created"],
            conditions: [{ field: "data.total", op: "exists" }],
          },
        ],
      },
    });
    expect(created.outcome).toBe("created");
    const taskId = created.resource.id as string;
    const got = await owner.call("scheduled_tasks_get", { id: taskId });
    expect(got.schedule).toEqual({ type: "manual" });
    expect(got.events).toMatchObject({
      once: false,
      maxRunsPerHour: 30,
      triggers: [
        {
          sourceId: source.id,
          eventTypes: ["order.created"],
          conditions: [{ field: "data.total", op: "exists" }],
          includeOwnEvents: false,
          status: "active",
        },
      ],
    });

    // Another member sees neither the private source nor its events.
    const other = await agent(f, f.other.subjectId);
    expect(await other.call("event_sources_list", {})).toMatchObject({ sources: [] });
    expect(await other.call("event_sources_list", { sourceId: source.id })).toEqual({
      error: expect.stringContaining("Event source not found"),
    });

    const body = JSON.stringify({
      type: "order.created",
      data: { id: "ord_1", total: 129, title: "Order 1" },
    });
    expect((await f.deliver(source.webhookUrl, signingSecret, body)).status).toBe(200);
    const started: EventOccurrenceToStart[] = [];
    await makeDue(f.workspace.id);
    await dispatchDueEventTriggers({
      db: db.db,
      settings: f.settings,
      bus: f.bus,
      startRun: async (occurrence) => {
        if (occurrence.taskId === taskId) started.push(occurrence);
      },
    });
    expect(started).toHaveLength(1);
    await markEventOccurrenceStarted(db.db, f.workspace.id, started[0]!.id);
    const task = await getScheduledTask(db.db, f.workspace.id, taskId);
    const run = await eventRun(task!, eventOccurrenceProducerKey(started[0]!.id));

    const runs = await owner.call("scheduled_task_runs_list", { taskId });
    expect(runs.runs[0].eventOccurrence).toEqual({
      triggerIds: [got.events.triggers[0].id],
      eventCount: 1,
    });
    const carried = await owner.call("events_get", { scheduledTaskRunId: run.id });
    expect(carried).toMatchObject({
      scheduledTaskRunId: run.id,
      eventCount: 1,
      events: [{ type: "order.created", subject: "ord_1", summary: "Order 1" }],
    });
    expect(carried.nextOffset).toBeUndefined();
    const eventId = carried.events[0].id as string;
    expect(await owner.call("events_get", { eventId })).toMatchObject({
      event: { id: eventId, type: "order.created", data: { id: "ord_1", total: 129 } },
    });
    expect(await other.call("events_get", { eventId })).toEqual({
      error: expect.stringContaining(`Event not found: ${eventId}`),
    });
    expect(await owner.call("events_get", {})).toEqual({
      error: expect.stringContaining("Pass either eventId or scheduledTaskRunId"),
    });

    // events replaces every trigger; an empty list removes them.
    const cleared = await owner.call("scheduled_tasks_update", {
      id: taskId,
      events: { triggers: [] },
    });
    expect(cleared.outcome).toBe("updated");
    expect((await owner.call("scheduled_tasks_get", { id: taskId })).events).toBeUndefined();
    await Promise.all([owner.close(), other.close()]);
  });
});

/**
 * A finished run for an occurrence. Only its link to the occurrence matters
 * here, so it skips the admission the worker goes through.
 */
async function eventRun(task: ScheduledTask, producerKey: string) {
  return await shared.admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    const [run] = await sql<{ id: string }[]>`
      insert into scheduled_task_runs (
        id, account_id, workspace_id, task_id, task_authority_revision, task_execution_digest,
        trigger_type, producer_key, fired_at, status, action_kind, completed_at
      ) values (
        ${crypto.randomUUID()}, ${task.accountId}, ${task.workspaceId}, ${task.id},
        ${task.authorityRevision}, ${task.executionDigest}, 'event', ${producerKey}, now(),
        'succeeded', 'agent_turn', now()
      ) returning id`;
    return run!;
  });
}

const TICKET_CREATED: FakeMcpEventType = {
  name: "ticket.created",
  description: "A ticket was created in a queue.",
  delivery: ["poll"],
  inputSchema: {
    type: "object",
    properties: { queue: { type: "string" } },
    required: ["queue"],
    additionalProperties: false,
  },
  payloadSchema: {
    type: "object",
    properties: { queue: { type: "string" }, title: { type: "string" } },
  },
};
const TICKET_CLOSED: FakeMcpEventType = {
  name: "ticket.closed",
  description: "A ticket was closed.",
  delivery: ["poll", "webhook"],
  inputSchema: { type: "object", properties: { queue: { type: "string" } } },
  payloadSchema: { type: "object", properties: { title: { type: "string" } } },
};

describe("MCP event sources", () => {
  const fakes: FakeMcpEventsServer[] = [];
  afterAll(async () => {
    for (const fake of fakes) await fake.stop();
  });

  async function mcpFixture(
    options: { profile?: FakeMcpEventsProfile; webhookBaseUrl?: string } = {},
  ) {
    let app: { request: (path: string, init: RequestInit) => Promise<Response> } | null = null;
    const fake = startFakeMcpEventsServer({
      // A server built for ChatGPT offers webhook delivery only.
      eventTypes:
        options.profile === "chatgpt"
          ? [{ ...TICKET_CLOSED, delivery: ["webhook"] }]
          : [TICKET_CREATED, TICKET_CLOSED],
      ...(options.profile ? { profile: options.profile } : {}),
      nextPollMs: 20_000,
      maxTtlMs: 3_600_000,
      webhookFetch: async (url, init) => await app!.request(new URL(url).pathname, init),
    });
    const plain = startFakeMcpEventsServer({ eventTypes: [], advertiseEvents: false });
    fakes.push(fake, plain);
    const f = await fixture({
      enabled: true,
      mcpServers: [
        { id: "events-fixture", name: "Events Fixture", url: fake.url },
        { id: "plain-fixture", name: "Plain Fixture", url: plain.url },
      ],
      ...(options.webhookBaseUrl ? { webhookBaseUrl: options.webhookBaseUrl } : {}),
    });
    app = f.app;
    const started: EventOccurrenceToStart[] = [];
    /** One pass of the subscription pump; `now` is the time its steps see. */
    const pump = async (now?: Date) => {
      await shared.admin`update mcp_event_subscriptions
        set next_action_at = now() - interval '1 second', lease_until = null
        where workspace_id = ${f.workspace.id}`;
      await pumpDueMcpEventSubscriptions({
        db: db.db,
        settings: f.settings,
        bus: f.bus,
        ...(now ? { now: () => now } : {}),
      });
    };
    const dispatch = async () => {
      await makeDue(f.workspace.id);
      await dispatchDueEventTriggers({
        db: db.db,
        settings: f.settings,
        bus: f.bus,
        startRun: async (occurrence) => {
          if (occurrence.workspaceId === f.workspace.id) started.push(occurrence);
        },
      });
    };
    const subscriptions = async () =>
      await shared.admin`select mode, poll_reason, poll_reason_at, route_id, cursor, gap_pending,
          server_subscription_id, failures
        from mcp_event_subscriptions where workspace_id = ${f.workspace.id}`;
    const createSource = async () => {
      const created = await f.app.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify({ kind: "mcp", serverId: "events-fixture" }),
      });
      expect(created.status).toBe(201);
      return (await f.json(created)).source as Record<string, any>;
    };
    const automation = async (sourceId: string, eventType: string, args: unknown) => {
      const response = await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId, eventTypes: [eventType], arguments: args }],
      });
      expect(response.status).toBe(201);
      return await f.json(response);
    };
    const task = async (id: string) =>
      await f.json(await f.app.request(`${f.tasks}/${id}`, { headers: f.owner.headers }));
    const events = async (sourceId: string) =>
      (
        await f.json(
          await f.app.request(`${f.sources}/${sourceId}/events`, { headers: f.owner.headers }),
        )
      ).events as Array<Record<string, any>>;
    const deliveries = async (sourceId: string) =>
      (
        await f.json(
          await f.app.request(`${f.sources}/${sourceId}/deliveries`, {
            headers: f.owner.headers,
          }),
        )
      ).deliveries as Array<Record<string, any>>;
    return {
      ...f,
      fake,
      started,
      pump,
      dispatch,
      subscriptions,
      createSource,
      automation,
      task,
      events,
      deliveries,
    };
  }

  test("a source is one person's connection to a server that offers events", async () => {
    const f = await mcpFixture();
    const asService = await f.app.request(f.sources, {
      method: "POST",
      headers: f.service,
      body: JSON.stringify({ kind: "mcp", serverId: "events-fixture" }),
    });
    expect(asService.status).toBe(422);
    const plain = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ kind: "mcp", serverId: "plain-fixture" }),
    });
    expect(plain.status).toBe(422);
    const unknown = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ kind: "mcp", serverId: "not-added" }),
    });
    expect(unknown.status).toBe(422);

    const source = await f.createSource();
    expect(source).toMatchObject({
      kind: "mcp",
      name: "Events Fixture",
      visibility: "private",
      webhookUrl: null,
      mcp: { serverId: "events-fixture" },
    });
    const madeShared = await f.app.request(`${f.sources}/${source.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ visibility: "workspace" }),
    });
    expect(madeShared.status).toBe(422);

    const { eventTypes } = await f.json(
      await f.app.request(`${f.sources}/${source.id}/event-types`, { headers: f.owner.headers }),
    );
    expect(eventTypes.map((entry: any) => entry.type)).toEqual(["ticket.created", "ticket.closed"]);
    expect(eventTypes[0]).toMatchObject({
      description: "A ticket was created in a queue.",
      argumentsSchema: TICKET_CREATED.inputSchema,
    });

    const invalid = await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: source.id, eventTypes: ["ticket.created"], arguments: { queue: 5 } }],
    });
    expect(invalid.status).toBe(422);
    const missingType = await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: source.id, eventTypes: ["ticket.deleted"], arguments: {} }],
    });
    expect(missingType.status).toBe(422);
    const twoTypes = await f.createAutomation(f.owner.headers, {
      triggers: [
        { sourceId: source.id, eventTypes: ["ticket.created", "ticket.closed"], arguments: {} },
      ],
    });
    expect(twoTypes.status).toBe(422);
  });

  test("a workspace source listens by URL, signed in by the credential provider", async () => {
    const f = await mcpFixture();
    const protectedServer = startFakeMcpEventsServer({
      eventTypes: [TICKET_CREATED],
      bearerToken: "listen-token",
    });
    fakes.push(protectedServer);
    const serverUrl = "https://events.example/mcp";
    // A person who is not an admin can't add one.
    const asMember = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ kind: "mcp", serverId: "product-events", url: serverUrl }),
    });
    expect(asMember.status).toBe(403);

    const provider = await f.app.request(`/v1/workspaces/${f.workspace.id}/credential-provider`, {
      method: "PUT",
      headers: f.service,
      body: JSON.stringify({ url: "https://provider.example/credentials" }),
    });
    expect(provider.status).toBe(201);
    const asked: Array<Record<string, any>> = [];
    const network = {
      // Any source's https URL reaches the local fake server.
      fetch: async (url: string | URL, init?: RequestInit) =>
        await fetch(String(url).replace(/^https:\/\/[^/]+\/mcp/, protectedServer.url), init),
      providerFetch: (async (_url: string | URL, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body));
        asked.push(body);
        return Response.json({
          status: "ok",
          mcp: [
            {
              url: body.eventSubscription.serverUrl,
              headers: { Authorization: "Bearer listen-token" },
            },
          ],
        });
      }) as never,
    };
    const add = async (url: string) =>
      await addMcpEventSource({
        db: db.db,
        settings: f.settings,
        accountId: f.workspace.accountId,
        workspaceId: f.workspace.id,
        createdBySubjectId: "service:product",
        ownerSubjectId: null,
        serverId: "product-events",
        url,
        ...network,
      });
    const source = await add(serverUrl);
    expect(source).toMatchObject({
      kind: "mcp",
      ownerSubjectId: null,
      visibility: "workspace",
      mcpServerUrl: serverUrl,
      connectionId: null,
    });
    expect(asked[0]).toMatchObject({
      purpose: "event_subscription",
      eventSubscription: { serverUrl },
      mcpServers: [{ id: "product-events", url: serverUrl }],
    });
    // Adding it again returns the same source; another URL for the same id conflicts.
    expect((await add(serverUrl)).id).toBe(source.id);
    await expect(add("https://other.example/mcp")).rejects.toMatchObject({ status: 409 });

    const listed = await f.json(
      await f.app.request(`${f.sources}/${source.id}`, { headers: f.owner.headers }),
    );
    expect(listed.source ?? listed).toMatchObject({
      visibility: "workspace",
      mcp: { serverId: "product-events", connectionId: null, url: serverUrl },
    });
  });

  test("a server that offers events is ready to use: its first use adds the person's source", async () => {
    const f = await mcpFixture();
    const ready = async (headers: Record<string, string>) =>
      (await f.json(await f.app.request(`${f.sources}/ready`, { headers }))).sources;
    const workspace = { key: "workspace", kind: "workspace", name: "This workspace" };
    // A server without events isn't offered, and a workspace key owns no sources.
    expect(await ready(f.owner.headers)).toEqual([
      { key: "mcp-server:events-fixture", kind: "mcp", name: "Events Fixture" },
      workspace,
    ]);
    expect(await ready(f.service)).toEqual([]);

    // An agent with no sources finds the server, reads its event types and
    // sets up an automation on it, without anyone adding a source first.
    const owner = await agent(f, f.owner.subjectId);
    expect(await owner.call("event_sources_list", {})).toEqual({
      sources: [],
      readyToAdd: [
        { id: "mcp-server:events-fixture", name: "Events Fixture", kind: "mcp" },
        { id: "workspace", name: "This workspace", kind: "workspace" },
      ],
    });
    const described = await owner.call("event_sources_list", {
      sourceId: "mcp-server:events-fixture",
    });
    expect(described.source).toMatchObject({ name: "Events Fixture", kind: "mcp" });
    expect(described.eventTypes.map((type: { type: string }) => type.type)).toEqual([
      "ticket.created",
      "ticket.closed",
    ]);
    const sourceId = described.source.id as string;
    const created = await owner.call("scheduled_tasks_create", {
      name: "Billing tickets",
      ...separateAgent,
      events: {
        triggers: [
          {
            sourceId: "mcp-server:events-fixture",
            eventTypes: ["ticket.created"],
            arguments: { queue: "billing" },
          },
        ],
      },
    });
    expect(created.outcome).toBe("created");
    const automation = await f.task(created.resource.id);
    expect(automation.events.triggers[0]).toMatchObject({ sourceId, status: "active" });
    expect(await ready(f.owner.headers)).toEqual([workspace]);
    expect((await owner.call("event_sources_list", {})).sources).toMatchObject([
      { id: sourceId, name: "Events Fixture", kind: "mcp" },
    ]);

    // The key keeps naming that same source.
    const again = await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: "mcp-server:events-fixture", eventTypes: ["ticket.closed"] }],
    });
    expect(again.status).toBe(201);
    expect((await f.json(again)).events.triggers[0].sourceId).toBe(sourceId);

    // A key for a server without events, or from a workspace key, fails plainly.
    const plain = await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: "mcp-server:plain-fixture", eventTypes: ["ticket.created"] }],
    });
    expect(plain.status).toBe(422);
    expect(await plain.text()).toContain("Trigger 1:");
    const asService = await f.createAutomation(f.service, {
      triggers: [{ sourceId: "mcp-server:events-fixture", eventTypes: ["ticket.created"] }],
    });
    expect(asService.status).toBe(422);

    // A session that can't set up automations isn't offered sources to add.
    const reader = await agent(f, f.other.subjectId, {}, ["scheduled_tasks:run"]);
    expect(await reader.call("event_sources_list", {})).not.toHaveProperty("readyToAdd");
    expect(
      await reader.call("event_sources_list", { sourceId: "mcp-server:events-fixture" }),
    ).toEqual({ error: expect.stringContaining("Event source not found") });

    // And the server's events wake the automation.
    await f.pump();
    await f.fake.emit("ticket.created", { queue: "billing", title: "Invoice wrong" });
    await f.pump();
    await f.dispatch();
    expect(f.started.map((run) => run.taskId)).toContain(automation.id);
    await Promise.all([owner.close(), reader.close()]);
  });

  test("fields and arguments every event type shares are listed once; types that differ keep their own", async () => {
    // A server whose hundreds of types share one payload and one arguments schema.
    const argumentsSchema = {
      type: "object",
      properties: {
        account: { type: "string", description: "Only events in this account" },
        region: { type: "string", description: "Only events in this region" },
      },
      required: ["account"],
      additionalProperties: false,
    };
    const payloadSchema = {
      type: "object",
      properties: Object.fromEntries(
        ["id", "account", "region", "title", "status", "actor"].map((name) => [
          name,
          { type: "string", description: `The record's ${name}` },
        ]),
      ),
    };
    const catalog: FakeMcpEventType[] = Array.from({ length: 300 }, (_, index) => ({
      name: `record_${index}.changed`,
      description: `Record ${index} changed.`,
      delivery: ["poll"],
      inputSchema: argumentsSchema,
      payloadSchema,
    }));
    const sharedShape = startFakeMcpEventsServer({ eventTypes: catalog });
    const mixed = startFakeMcpEventsServer({ eventTypes: [TICKET_CREATED, TICKET_CLOSED] });
    fakes.push(sharedShape, mixed);
    const f = await fixture({
      enabled: true,
      mcpServers: [
        { id: "shared-fixture", name: "Shared Fixture", url: sharedShape.url },
        { id: "mixed-fixture", name: "Mixed Fixture", url: mixed.url },
      ],
    });
    const owner = await agent(f, f.owner.subjectId);

    const described = await owner.call("event_sources_list", {
      sourceId: "mcp-server:shared-fixture",
    });
    expect(described.everyEventType).toEqual({
      fields: Object.keys(payloadSchema.properties).map((name) => ({
        field: `data.${name}`,
        description: `The record's ${name}`,
      })),
      argumentsSchema,
    });
    expect(described.eventTypes).toEqual(
      catalog.map(({ name, description }) => ({ type: name, description })),
    );

    // Types with different fields or arguments each keep theirs, as before.
    const separate = await owner.call("event_sources_list", {
      sourceId: "mcp-server:mixed-fixture",
    });
    expect(separate).not.toHaveProperty("everyEventType");
    expect(separate.eventTypes).toEqual([
      {
        type: "ticket.created",
        description: "A ticket was created in a queue.",
        fields: ["data.queue", "data.title"],
        argumentsSchema: TICKET_CREATED.inputSchema,
      },
      {
        type: "ticket.closed",
        description: "A ticket was closed.",
        fields: ["data.title"],
        argumentsSchema: TICKET_CLOSED.inputSchema,
      },
    ]);

    // A trigger uses the shared arguments like a type's own.
    const created = await owner.call("scheduled_tasks_create", {
      name: "Record 7",
      ...separateAgent,
      events: {
        triggers: [
          {
            sourceId: "mcp-server:shared-fixture",
            eventTypes: ["record_7.changed"],
            arguments: { account: "acme" },
          },
        ],
      },
    });
    expect(created.outcome).toBe("created");
    await owner.close();
  });

  test("a polled stream delivers new events once, in order, and wakes the automation", async () => {
    const f = await mcpFixture();
    const source = await f.createSource();
    const automation = await f.automation(source.id, "ticket.created", { queue: "billing" });
    expect(automation.events.triggers[0]).toMatchObject({
      eventTypes: ["ticket.created"],
      arguments: { queue: "billing" },
      status: "active",
    });

    // The first step only learns where "now" is; earlier events are not replayed.
    await f.fake.emit("ticket.created", { queue: "billing", title: "Before" });
    await f.pump();
    expect(await f.subscriptions()).toMatchObject([{ mode: "poll", cursor: "c1" }]);
    expect(f.fake.requestsFor("events/poll")[0]?.params).toMatchObject({
      name: "ticket.created",
      arguments: { queue: "billing" },
      cursor: null,
    });
    expect(f.fake.requestsFor("events/poll")[0]?.mcpName).toBe("ticket.created");

    await f.fake.emit("ticket.created", { queue: "billing", title: "First" }, { eventId: "t-1" });
    await f.fake.emit("ticket.created", { queue: "support", title: "Other queue" });
    await f.fake.emit("ticket.created", { queue: "billing", title: "Second" }, { eventId: "t-2" });
    // The server sends the same event again; it is stored once.
    await f.fake.emit("ticket.created", { queue: "billing", title: "First" }, { eventId: "t-1" });
    await f.pump();
    const stored = await f.events(source.id);
    expect(stored.map((event) => event.data.title)).toEqual(["Second", "First"]);
    expect(stored.every((event) => event.type === "ticket.created")).toBe(true);
    expect(await f.subscriptions()).toMatchObject([{ cursor: "c5", gap_pending: false }]);

    await f.dispatch();
    expect(f.started.map((run) => run.taskId)).toContain(automation.id);

    // Polling again without news stores nothing and fires nothing.
    const runs = f.started.length;
    await f.pump();
    expect(await f.events(source.id)).toHaveLength(2);
    await f.dispatch();
    expect(f.started).toHaveLength(runs);

    // History that expired before the next poll is reported as a gap.
    await f.fake.emit("ticket.created", { queue: "billing", title: "Lost" });
    f.fake.expireHistory();
    await f.fake.emit("ticket.created", { queue: "billing", title: "After the gap" });
    await f.pump();
    const [latest] = await f.events(source.id);
    expect(latest).toMatchObject({ data: { title: "After the gap" }, gapBefore: true });

    // A replayed poll page fires its events again.
    const [page] = await f.deliveries(source.id);
    const replay = await f.app.request(`${f.sources}/${source.id}/deliveries/${page!.id}/replay`, {
      method: "POST",
      headers: f.owner.headers,
    });
    expect(replay.status).toBe(201);
    expect((await f.json(replay)).delivery.eventIds).toHaveLength(1);
    const tested = await f.app.request(`${f.sources}/${source.id}/test`, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ type: "ticket.created", data: { queue: "billing", title: "Test" } }),
    });
    expect(tested.status).toBe(201);
    expect((await f.json(tested)).matchedAutomationIds).toEqual([automation.id]);
  });

  test("a refusal blocks the triggers until it clears, and pausing ends the subscription", async () => {
    const f = await mcpFixture();
    const source = await f.createSource();
    const automation = await f.automation(source.id, "ticket.created", { queue: "billing" });
    await f.pump();

    f.fake.failNext("events/poll", { code: -32_024, message: "Queue is private", data: {} });
    await f.pump();
    const blocked = await f.task(automation.id);
    expect(blocked.events.triggers[0]).toMatchObject({ status: "blocked" });
    expect(blocked.events.triggers[0].statusReason).toContain("Queue is private");
    expect(blocked.events.triggers[0]).toMatchObject({
      statusReasonCode: "forbidden",
      statusReasonDetail: "Queue is private",
    });
    // A refusal of one trigger's settings is not about the source: it stays active.
    expect(
      await f.json(await f.app.request(`${f.sources}/${source.id}`, { headers: f.owner.headers })),
    ).toMatchObject({ status: "active" });

    await f.pump();
    expect((await f.task(automation.id)).events.triggers[0]).toMatchObject({
      status: "active",
      statusReason: null,
      statusReasonCode: null,
      statusReasonDetail: null,
    });

    const paused = await f.app.request(`${f.tasks}/${automation.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ status: "paused" }),
    });
    expect(paused.status).toBe(200);
    await f.pump();
    expect(await f.subscriptions()).toHaveLength(0);

    const resumed = await f.app.request(`${f.tasks}/${automation.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ status: "active" }),
    });
    expect(resumed.status).toBe(200);
    await f.pump();
    expect(await f.subscriptions()).toMatchObject([{ mode: "poll" }]);
  });

  test("identical triggers share one subscription; different arguments never cross-fire", async () => {
    const f = await mcpFixture();
    const source = await f.createSource();
    const billing = await f.automation(source.id, "ticket.created", { queue: "billing" });
    const billingToo = await f.automation(source.id, "ticket.created", { queue: "billing" });
    const support = await f.automation(source.id, "ticket.created", { queue: "support" });
    await f.pump();
    expect(await f.subscriptions()).toHaveLength(2);
    expect(f.fake.requestsFor("events/poll")).toHaveLength(2);

    await f.fake.emit("ticket.created", { queue: "billing", title: "Invoice wrong" });
    await f.pump();
    await f.dispatch();
    expect(f.started.map((run) => run.taskId).sort()).toEqual([billing.id, billingToo.id].sort());
    expect(f.started.map((run) => run.taskId)).not.toContain(support.id);
  });

  test("webhook delivery goes to the deployment's separate webhook address", async () => {
    const f = await mcpFixture({ webhookBaseUrl: "https://hooks.opengeni.example:8443/" });
    const source = await f.createSource();
    await f.automation(source.id, "ticket.closed", { queue: "billing" });
    await f.pump();
    const [subscription] = await f.subscriptions();
    expect(subscription).toMatchObject({ mode: "webhook", failures: 0 });
    const url = f.fake.subscriptions.get(String(subscription!.server_subscription_id))!.url;
    expect(url).toStartWith("https://hooks.opengeni.example:8443/v1/webhooks/events/");
    expect(f.fake.posts.map((post) => [JSON.parse(post.body).type, post.status])).toEqual([
      ["verification", 200],
    ]);
  });

  test("a webhook stream verifies, delivers, dedupes, reports gaps and resubscribes", async () => {
    const f = await mcpFixture();
    const source = await f.createSource();
    const automation = await f.automation(source.id, "ticket.closed", { queue: "billing" });

    await f.pump();
    const [subscription] = await f.subscriptions();
    expect(subscription).toMatchObject({ mode: "webhook", failures: 0 });
    const serverId = String(subscription!.server_subscription_id);
    expect(serverId).toStartWith("sub_");
    expect(f.fake.posts.map((post) => [JSON.parse(post.body).type, post.status])).toEqual([
      ["verification", 200],
    ]);
    const url = f.fake.subscriptions.get(serverId)!.url;
    expect(url).toStartWith("https://opengeni.example/v1/webhooks/events/");

    await f.fake.emit("ticket.closed", { queue: "billing", title: "Refund sent" });
    await f.fake.emit("ticket.closed", { queue: "support", title: "Not ours" });
    const delivered = f.fake.posts.at(-1)!;
    expect(delivered.status).toBe(200);
    expect(f.fake.posts).toHaveLength(2);
    // A retried POST keeps its webhook-id and is recorded once.
    expect((await f.fake.redeliver(delivered)).status).toBe(200);
    expect(await f.events(source.id)).toHaveLength(1);
    expect((await f.deliveries(source.id))[0]).toMatchObject({
      status: "accepted",
      duplicateCount: 1,
    });
    await f.dispatch();
    expect(f.started.map((run) => run.taskId)).toEqual([automation.id]);

    expect((await f.fake.sendGap(serverId)).status).toBe(200);
    await f.fake.emit("ticket.closed", { queue: "billing", title: "After a gap" });
    expect((await f.events(source.id))[0]).toMatchObject({
      data: { title: "After a gap" },
      gapBefore: true,
    });

    // Refreshing keeps the same server subscription and does not verify again.
    await f.pump();
    expect(f.fake.subscriptions.get(serverId)?.refreshes).toBe(1);

    // The server ends the subscription; the next step subscribes again.
    const terminated = await f.fake.terminate(serverId, {
      code: -32_603,
      message: "Server restarted",
    });
    expect(terminated.status).toBe(200);
    expect(f.fake.subscriptions.size).toBe(0);
    await f.pump();
    expect([...f.fake.subscriptions.keys()]).toEqual([serverId]);

    // A delivery for a subscription Opengeni no longer has is answered 410 Gone.
    const paused = await f.app.request(`${f.tasks}/${automation.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ status: "paused" }),
    });
    expect(paused.status).toBe(200);
    await f.pump();
    expect(f.fake.subscriptions.size).toBe(0);
    expect(await f.subscriptions()).toHaveLength(0);
    const late = await f.app.request(new URL(url).pathname, {
      method: "POST",
      headers: { "content-type": "application/json", "x-mcp-subscription-id": serverId },
      body: delivered.body,
    });
    expect(late.status).toBe(410);
  });

  test("a webhook the server can't reach falls back to polling", async () => {
    const f = await mcpFixture();
    const source = await f.createSource();
    const automation = await f.automation(source.id, "ticket.closed", {});
    f.fake.failNext("events/subscribe", {
      code: -32_027,
      message: "Callback endpoint error",
      data: { reason: "dns" },
    });
    await f.pump();
    expect(await f.subscriptions()).toMatchObject([
      { mode: "poll", poll_reason: "callback_failed", failures: 0 },
    ]);
    await f.fake.emit("ticket.closed", { title: "Polled instead" });
    await f.pump();
    // Polling sticks for a day: the webhook is not tried again meanwhile.
    expect(f.fake.requestsFor("events/subscribe")).toHaveLength(1);
    expect(f.fake.requestsFor("events/poll")).toHaveLength(2);
    expect((await f.events(source.id)).map((event) => event.data.title)).toEqual([
      "Polled instead",
    ]);
    expect((await f.task(automation.id)).events.triggers[0].status).toBe("active");
  });

  test("a step another one took over can't change how a stream's events arrive", async () => {
    const f = await mcpFixture();
    const source = await f.createSource();
    await f.automation(source.id, "ticket.closed", {});
    f.fake.failNext("events/subscribe", {
      code: -32_027,
      message: "Callback endpoint error",
      data: { reason: "dns" },
    });
    await f.pump();
    const [{ id }] = await shared.admin<{ id: string }[]>`
      select id from mcp_event_subscriptions where workspace_id = ${f.workspace.id}`;
    const claim = async () => {
      await shared.admin`update mcp_event_subscriptions
        set next_action_at = now() - interval '1 second', lease_until = null where id = ${id}`;
      return (await claimMcpEventSubscription(db.db, f.workspace.id, id, 60_000))!.subscription
        .claimGeneration;
    };
    // One step claims the polling stream to move it to webhook and stalls;
    // another takes it over and moves it.
    const stalled = await claim();
    const current = await claim();
    const secret = encryptEnvironmentValue(
      new Uint8Array(32).fill(7),
      "whsec_dGVzdHRlc3R0ZXN0dGVzdA==",
    );
    await expect(
      ensureMcpEventSubscriptionWebhook(db.db, f.workspace.id, id, secret, stalled),
    ).rejects.toThrow(EventFeedLeaseLostError);
    const route = await ensureMcpEventSubscriptionWebhook(
      db.db,
      f.workspace.id,
      id,
      secret,
      current,
    );
    expect(route?.routeId).toBeString();

    // The stalled step's subscribe fails late: its fallback to polling leaves
    // the newer step's webhook in place.
    await expect(
      dropMcpEventSubscriptionWebhook(
        db.db,
        f.workspace.id,
        id,
        { reason: "callback_failed", since: new Date() },
        stalled,
      ),
    ).rejects.toThrow(EventFeedLeaseLostError);
    expect(await f.subscriptions()).toMatchObject([{ mode: "webhook", route_id: route!.routeId }]);
    const [kept] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from event_ingress_routes where route_id = ${route!.routeId}`;
    expect(kept!.count).toBe(1);
  });

  test("a polled stream moves to webhook once its server offers it, losing and repeating no event", async () => {
    const f = await mcpFixture();
    const source = await f.createSource();
    const automation = await f.automation(source.id, "ticket.created", { queue: "billing" });
    await f.pump();
    // The type offers only polling, so it polls for want of a webhook.
    expect(await f.subscriptions()).toMatchObject([{ mode: "poll", poll_reason: "not_offered" }]);
    await f.fake.emit("ticket.created", { queue: "billing", title: "Polled" }, { eventId: "t-1" });
    await f.pump();

    // The server starts offering webhook delivery while an event waits to be polled.
    await f.fake.emit(
      "ticket.created",
      { queue: "billing", title: "Replayed" },
      { eventId: "t-2" },
    );
    f.fake.setEventTypes([{ ...TICKET_CREATED, delivery: ["poll", "webhook"] }, TICKET_CLOSED]);
    const [polling] = await f.subscriptions();
    const polls = f.fake.requestsFor("events/poll").length;
    // The step reads the event types again an hour on and sees the webhook.
    await f.pump(new Date(Date.now() + 61 * 60_000));
    expect(await f.subscriptions()).toMatchObject([
      { mode: "webhook", poll_reason: null, poll_reason_at: null, failures: 0 },
    ]);
    // It subscribed from its last poll cursor and stopped polling.
    expect(f.fake.requestsFor("events/subscribe")).toHaveLength(1);
    expect(f.fake.requestsFor("events/subscribe")[0]?.params).toMatchObject({
      cursor: polling!.cursor,
    });
    expect(f.fake.requestsFor("events/poll")).toHaveLength(polls);

    await f.fake.emit("ticket.created", { queue: "billing", title: "Pushed" }, { eventId: "t-3" });
    // The server sends an event that already arrived by poll; it is stored once.
    await f.fake.emit("ticket.created", { queue: "billing", title: "Polled" }, { eventId: "t-1" });
    await f.pump();
    expect(f.fake.requestsFor("events/poll")).toHaveLength(polls);
    expect((await f.events(source.id)).map((event) => event.data.title)).toEqual([
      "Pushed",
      "Replayed",
      "Polled",
    ]);
    await f.dispatch();
    expect(f.started.map((run) => run.taskId)).toContain(automation.id);
  });

  test("a failed move to webhook keeps the stream polling, and it tries again a day later", async () => {
    const f = await mcpFixture();
    const source = await f.createSource();
    await f.automation(source.id, "ticket.created", { queue: "billing" });
    await f.pump();
    await f.fake.emit("ticket.created", { queue: "billing", title: "Before" }, { eventId: "t-1" });
    await f.pump();

    f.fake.setEventTypes([{ ...TICKET_CREATED, delivery: ["poll", "webhook"] }, TICKET_CLOSED]);
    await f.fake.emit(
      "ticket.created",
      { queue: "billing", title: "Meanwhile" },
      { eventId: "t-2" },
    );
    f.fake.failNext("events/subscribe", {
      code: -32_027,
      message: "Callback endpoint error",
      data: { reason: "dns" },
    });
    const failedAt = new Date(Date.now() + 61 * 60_000);
    await f.pump(failedAt);
    // The step polled instead, so the waiting event still arrived.
    const [failed] = await f.subscriptions();
    expect(failed).toMatchObject({
      mode: "poll",
      poll_reason: "callback_failed",
      route_id: null,
      failures: 0,
    });
    expect(new Date(failed!.poll_reason_at).getTime()).toBe(failedAt.getTime());
    expect((await f.events(source.id)).map((event) => event.data.title)).toEqual([
      "Meanwhile",
      "Before",
    ]);

    // For a day it keeps polling and doesn't try the webhook.
    await f.fake.emit("ticket.created", { queue: "billing", title: "Still polled" });
    await f.pump(new Date(failedAt.getTime() + 23 * 60 * 60_000));
    expect(f.fake.requestsFor("events/subscribe")).toHaveLength(1);
    expect(await f.subscriptions()).toMatchObject([
      { mode: "poll", poll_reason: "callback_failed" },
    ]);
    expect((await f.events(source.id)).map((event) => event.data.title)).toEqual([
      "Still polled",
      "Meanwhile",
      "Before",
    ]);

    // A day after the failure it tries again, from the cursor polling reached.
    const [polling] = await f.subscriptions();
    await f.pump(new Date(failedAt.getTime() + 24 * 60 * 60_000 + 1_000));
    expect(f.fake.requestsFor("events/subscribe")).toHaveLength(2);
    expect(f.fake.requestsFor("events/subscribe")[1]?.params).toMatchObject({
      cursor: polling!.cursor,
    });
    expect(await f.subscriptions()).toMatchObject([
      { mode: "webhook", poll_reason: null, failures: 0 },
    ]);
    expect(await f.events(source.id)).toHaveLength(3);
  });

  test("a server built for ChatGPT's earlier draft works over webhooks", async () => {
    const f = await mcpFixture({ profile: "chatgpt" });
    const source = await f.createSource();
    const { eventTypes } = await f.json(
      await f.app.request(`${f.sources}/${source.id}/event-types`, { headers: f.owner.headers }),
    );
    expect(eventTypes.map((entry: any) => entry.type)).toEqual(["ticket.closed"]);
    const automation = await f.automation(source.id, "ticket.closed", { queue: "billing" });

    await f.pump();
    const [subscription] = await f.subscriptions();
    expect(subscription).toMatchObject({ mode: "webhook", failures: 0 });
    const serverId = String(subscription!.server_subscription_id);

    // Its deliveries reuse the event id as webhook-id; a retry is still recorded once.
    const event = await f.fake.emit("ticket.closed", { queue: "billing", title: "Refund sent" });
    const delivered = f.fake.posts.at(-1)!;
    expect(delivered).toMatchObject({ webhookId: event.eventId, status: 200 });
    expect((await f.fake.redeliver(delivered)).status).toBe(200);
    expect((await f.events(source.id)).map((stored) => stored.data.title)).toEqual(["Refund sent"]);
    await f.dispatch();
    expect(f.started.map((run) => run.taskId)).toEqual([automation.id]);

    // Access revoked, in the draft's numbering: the trigger is blocked, not retried quietly.
    await f.fake.terminate(serverId, { code: -32_012, message: "Forbidden" });
    f.fake.failNext("events/subscribe", { code: -32_012, message: "Forbidden" });
    await f.pump();
    expect((await f.task(automation.id)).events.triggers[0].status).toBe("blocked");
  });

  test("overlapping webhook streams that share a webhook-id each get the event once", async () => {
    // This server reuses the event id as webhook-id, so every subscription
    // the event matches gets a POST with the same webhook-id.
    const f = await mcpFixture({ profile: "chatgpt" });
    const source = await f.createSource();
    const billing = await f.automation(source.id, "ticket.closed", { queue: "billing" });
    const everyQueue = await f.automation(source.id, "ticket.closed", {});
    await f.automation(source.id, "ticket.closed", { queue: "support" });
    await f.pump();
    expect((await f.subscriptions()).map((subscription) => subscription.mode)).toEqual([
      "webhook",
      "webhook",
      "webhook",
    ]);

    const event = await f.fake.emit("ticket.closed", { queue: "billing", title: "Refund sent" });
    const posts = f.fake.posts.filter((post) => post.webhookId === event.eventId);
    expect(posts.map((post) => post.status)).toEqual([200, 200]);
    // Each stream stored the event once, and neither delivery is the other's duplicate.
    expect((await f.events(source.id)).map((stored) => stored.data.title)).toEqual([
      "Refund sent",
      "Refund sent",
    ]);
    expect(
      (await f.deliveries(source.id)).map((delivery) => [delivery.status, delivery.duplicateCount]),
    ).toEqual([
      ["accepted", 0],
      ["accepted", 0],
    ]);

    // A true redelivery on one stream is still only counted.
    expect((await f.fake.redeliver(posts[0]!)).status).toBe(200);
    expect(await f.events(source.id)).toHaveLength(2);
    expect(
      (await f.deliveries(source.id)).map((delivery) => delivery.duplicateCount).sort(),
    ).toEqual([0, 1]);

    // A redelivery whose first attempt was stored under the earlier,
    // stream-less key is stored again but adds no event.
    await shared.admin`update event_deliveries set dedupe_key = ${`webhook-id:${event.eventId}`}
      where source_id = ${source.id} and duplicate_count = 0`;
    expect((await f.fake.redeliver(posts[1]!)).status).toBe(200);
    expect(await f.deliveries(source.id)).toHaveLength(3);
    expect(await f.events(source.id)).toHaveLength(2);

    await f.dispatch();
    // Each matching automation runs once; the other queue's never does.
    expect(f.started.map((run) => run.taskId).sort()).toEqual([billing.id, everyQueue.id].sort());
  });

  test("polling keeps one MCP session: one handshake and one events/list, then only polls", async () => {
    const stub = startSessionfulMcpEventsStub({ nextPollMs: 30_000 });
    try {
      const f = await fixture({
        enabled: true,
        mcpServers: [{ id: "session-stub", name: "Session Stub", url: stub.url }],
      });
      const created = await f.app.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify({ kind: "mcp", serverId: "session-stub" }),
      });
      expect(created.status).toBe(201);
      const source = (await f.json(created)).source as { id: string };
      for (const queue of ["billing", "support"]) {
        const automation = await f.createAutomation(f.owner.headers, {
          triggers: [{ sourceId: source.id, eventTypes: ["ticket.created"], arguments: { queue } }],
        });
        expect(automation.status).toBe(201);
      }
      // Setting up the source and its triggers connects on its own; count the polling alone.
      stub.reset();
      let clock = Date.now();
      const pump = async () => {
        await shared.admin`update mcp_event_subscriptions
          set next_action_at = now() - interval '1 second', lease_until = null
          where workspace_id = ${f.workspace.id}`;
        await pumpDueMcpEventSubscriptions({
          db: db.db,
          settings: f.settings,
          bus: f.bus,
          now: () => new Date(clock),
        });
        clock += 30_000;
      };
      const polls = 5;
      for (let step = 0; step < polls; step += 1) await pump();
      // Two subscriptions to one server with one sign-in share a session. Its
      // handshake is the era probe (`server/discover`, which this 2025-era
      // server doesn't know), `initialize` and `notifications/initialized`.
      expect(stub.counts()).toEqual({
        "server/discover": 1,
        initialize: 1,
        "notifications/initialized": 1,
        "events/list": 1,
        "events/poll": polls * 2,
      });
      expect(stub.sessionsOpened).toBe(1);

      // The server forgets the session: a poll on it is refused with 404, and
      // the step starts one new session and polls again on it. Both steps run
      // at once, so either one or both may meet the old session first. The
      // server is known to be 2025-era by now, so the new session skips the probe.
      stub.expireSessions();
      await pump();
      const rejected = stub.rejectedForExpiredSession;
      expect([1, 2]).toContain(rejected);
      expect(stub.counts()).toEqual({
        "server/discover": 1,
        initialize: 2,
        "notifications/initialized": 2,
        "events/list": 2,
        "events/poll": polls * 2 + 2 + rejected,
      });
      const rows = await shared.admin`select failures, cursor from mcp_event_subscriptions
        where workspace_id = ${f.workspace.id}`;
      expect(rows.map((row) => row.failures)).toEqual([0, 0]);

      // Polling carries on in the new session.
      await pump();
      expect(stub.counts()).toMatchObject({
        initialize: 2,
        "events/list": 2,
        "events/poll": polls * 2 + 4 + rejected,
      });
    } finally {
      await stub.stop();
    }
  });
});

/**
 * A 2025-era MCP server that keeps sessions, as most deployed servers do: it
 * answers `initialize` with an `Mcp-Session-Id`, refuses requests without a
 * session, answers 404 to a session it no longer knows, and counts every
 * JSON-RPC message it receives by method.
 */
function startSessionfulMcpEventsStub(options: { nextPollMs: number }) {
  const sessions = new Set<string>();
  let counts: Record<string, number> = {};
  let sessionsOpened = 0;
  let rejectedForExpiredSession = 0;
  const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const sessionId = request.headers.get("mcp-session-id");
      if (request.method === "DELETE") {
        if (sessionId) sessions.delete(sessionId);
        return new Response(null, { status: 200 });
      }
      // No server-to-client stream.
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const message = (await request.json()) as {
        id?: number | string;
        method: string;
        params?: Record<string, any>;
      };
      counts[message.method] = (counts[message.method] ?? 0) + 1;
      // A 2025-era server: it doesn't know the 2026 era probe.
      if (message.method === "server/discover") {
        return json({
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32_601, message: "Method not found" },
        });
      }
      if (message.method === "initialize" && !sessionId) {
        const id = crypto.randomUUID();
        sessions.add(id);
        sessionsOpened += 1;
        return json(
          {
            jsonrpc: "2.0",
            id: message.id,
            result: {
              protocolVersion: message.params?.protocolVersion,
              capabilities: { extensions: { "io.modelcontextprotocol/events": {} } },
              serverInfo: { name: "session-stub", version: "1.0.0" },
            },
          },
          200,
          { "mcp-session-id": id },
        );
      }
      if (!sessionId) {
        return json(
          {
            jsonrpc: "2.0",
            id: message.id ?? null,
            error: { code: -32_000, message: "Bad Request: No valid session ID provided" },
          },
          400,
        );
      }
      if (!sessions.has(sessionId)) {
        rejectedForExpiredSession += 1;
        return json(
          {
            jsonrpc: "2.0",
            id: message.id ?? null,
            error: { code: -32_001, message: "Session not found" },
          },
          404,
        );
      }
      if (message.id === undefined) return new Response(null, { status: 202 });
      if (message.method === "events/list") {
        return json({
          jsonrpc: "2.0",
          id: message.id,
          result: { events: [TICKET_CREATED] },
        });
      }
      if (message.method === "events/poll") {
        return json({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            events: [],
            cursor: "c0",
            hasMore: false,
            nextPollMs: options.nextPollMs,
          },
        });
      }
      return json({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32_601, message: "Method not found" },
      });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}/mcp`,
    counts: () => ({ ...counts }),
    get sessionsOpened() {
      return sessionsOpened;
    },
    get rejectedForExpiredSession() {
      return rejectedForExpiredSession;
    },
    reset() {
      counts = {};
      sessionsOpened = 0;
      rejectedForExpiredSession = 0;
    },
    expireSessions() {
      sessions.clear();
    },
    stop: async () => await server.stop(true),
  };
}

describe("GitHub event sources", () => {
  const webhookSecret = "github-hook-secret";
  let nextInstallationId = 700_000 + Math.floor(Math.random() * 100_000) * 10;

  function fakeGitHubApp(events: string[], webhookUrl: string | null = null) {
    const setUrls: string[] = [];
    let current = webhookUrl;
    return {
      setUrls,
      api: {
        getWebhookSetup: async () => ({ webhookUrl: current, events }),
        setWebhookUrl: async ({ url }: { url: string }) => {
          setUrls.push(url);
          current = url;
        },
      },
    };
  }

  async function githubFixture(
    app: { api: AppDependencies["githubAppApi"] },
    options: {
      webhookBaseUrl?: string;
      enabled?: boolean;
      intake?: Partial<Omit<GitHubWebhookIntakeOptions, "settings">>;
    } = {},
  ) {
    const { enabled = true, ...rest } = options;
    const f = await fixture({
      enabled,
      github: { webhookSecret, appSlug: "opengeni-agent", api: app.api },
      ...rest,
    });
    const bind = async (
      installationId: number,
      repositoryIds: number[],
      deployment = f.settings,
    ) => {
      const checkedAt = new Date();
      await bindAuthorizedGitHubInstallationRepositories(db.db, {
        accountId: f.workspace.accountId,
        workspaceId: f.workspace.id,
        installationId,
        githubAccountId: 9001,
        accountLogin: "acme",
        accountType: "Organization",
        linkedBySubjectId: f.owner.subjectId,
        githubActorId: 9002,
        githubActorLogin: "owner",
        authorityKind: "organization_owner",
        authorityCheckedAt: checkedAt,
        authorityExpiresAt: new Date(checkedAt.getTime() + 5 * 60_000),
        authorityNonce: `github-events-${crypto.randomUUID()}`,
        repositoryIds,
        eventRouteSecret: eventRouteSecret(deployment),
      });
    };
    const addSource = async (target = f.app) =>
      await target.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify({ kind: "github" }),
      });
    return { ...f, bind, addSource };
  }

  function installation(): number {
    nextInstallationId += 1;
    return nextInstallationId;
  }

  function pullRequestOpened(
    installationId: number,
    repositoryId: number,
    sender: { login: string; type: string } = { login: "octocat", type: "User" },
  ): string {
    return JSON.stringify({
      action: "opened",
      installation: { id: installationId },
      repository: {
        id: repositoryId,
        name: "api",
        full_name: "acme/api",
        owner: { login: "acme" },
      },
      sender,
      pull_request: {
        number: 7,
        title: "Add retries",
        html_url: "https://github.com/acme/api/pull/7",
      },
    });
  }

  function signed(
    body: string,
    event: string,
    delivery = crypto.randomUUID(),
    secret = webhookSecret,
  ) {
    return {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": event,
        "x-github-delivery": delivery,
        "x-hub-signature-256": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
      },
      body,
    };
  }

  test("a workspace's GitHub source receives its repositories' events and wakes automations", async () => {
    const github = fakeGitHubApp(["pull_request", "push"]);
    const f = await githubFixture(github);
    const installationId = installation();

    const unconnected = await f.addSource();
    expect(unconnected.status).toBe(422);
    expect(await unconnected.text()).toContain("Connect GitHub to this workspace first");

    await f.bind(installationId, [601]);
    const created = await f.addSource();
    expect(created.status).toBe(201);
    const { source } = await f.json(created);
    expect(source).toMatchObject({
      kind: "github",
      name: "GitHub",
      ownerSubjectId: null,
      visibility: "workspace",
      webhookUrl: null,
    });
    // The App had no webhook, so it now sends its webhooks here.
    expect(github.setUrls).toEqual(["https://opengeni.example/v1/webhooks/github"]);
    // Adding it again returns the same source and leaves the App alone.
    expect((await f.json(await f.addSource())).source.id).toBe(source.id);
    expect(github.setUrls).toHaveLength(1);
    expect(
      (await f.app.request(`${f.sources}/${source.id}`, { headers: f.other.headers })).status,
    ).toBe(200);

    const types = await f.json(
      await f.app.request(`${f.sources}/${source.id}/event-types`, { headers: f.owner.headers }),
    );
    const byType = new Map<string, any>(types.eventTypes.map((entry: any) => [entry.type, entry]));
    expect(byType.get("pull_request.opened")).toMatchObject({ available: true });
    expect(byType.get("issues.opened")).toMatchObject({ available: false });

    const automationResponse = await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: source.id, eventTypes: ["pull_request.opened"] }],
    });
    expect(automationResponse.status).toBe(201);
    const automation = await f.json(automationResponse);

    const deliveryId = crypto.randomUUID();
    const body = pullRequestOpened(installationId, 601);
    const received = await f.app.request(
      "/v1/webhooks/github",
      signed(body, "pull_request", deliveryId),
    );
    expect(received.status).toBe(200);
    expect(await f.json(received)).toEqual({ deliveries: 1 });
    // GitHub redelivering the same delivery is recorded once.
    await f.app.request("/v1/webhooks/github", signed(body, "pull_request", deliveryId));
    // Another repository of the installation, or another installation, is not this workspace's.
    const otherRepository = await f.app.request(
      "/v1/webhooks/github",
      signed(pullRequestOpened(installationId, 602), "pull_request"),
    );
    expect(await f.json(otherRepository)).toEqual({ deliveries: 0 });
    const otherInstallation = await f.app.request(
      "/v1/webhooks/github",
      signed(pullRequestOpened(installation(), 601), "pull_request"),
    );
    expect(await f.json(otherInstallation)).toEqual({ deliveries: 0 });
    // Events made by Opengeni's own App are kept but leave the trigger alone.
    const own = await f.app.request(
      "/v1/webhooks/github",
      signed(
        pullRequestOpened(installationId, 601, { login: "opengeni-agent[bot]", type: "Bot" }),
        "pull_request",
      ),
    );
    expect(await f.json(own)).toEqual({ deliveries: 1 });
    const forged = await f.app.request(
      "/v1/webhooks/github",
      signed(body, "pull_request", crypto.randomUUID(), "not-the-secret"),
    );
    expect(forged.status).toBe(401);

    const deliveries = await f.json(
      await f.app.request(`${f.sources}/${source.id}/deliveries`, { headers: f.owner.headers }),
    );
    expect(deliveries.deliveries).toHaveLength(2);
    expect(deliveries.deliveries[1]).toMatchObject({
      status: "accepted",
      duplicateCount: 1,
      bodyRetained: true,
    });
    const events = await f.json(
      await f.app.request(`${f.sources}/${source.id}/events`, { headers: f.owner.headers }),
    );
    expect(events.events.map((event: any) => [event.type, event.actor.kind])).toEqual([
      ["pull_request.opened", "opengeni"],
      ["pull_request.opened", "person"],
    ]);
    expect(events.events[1]).toMatchObject({
      subject: "acme/api#7",
      summary: "Pull request opened: acme/api#7 Add retries",
    });
    const [queued] =
      await shared.admin`select count(*)::int as count from scheduled_task_event_inbox
      where task_id = ${automation.id}`;
    expect(queued!.count).toBe(1);

    const started: EventOccurrenceToStart[] = [];
    const dispatch = () =>
      dispatchDueEventTriggers({
        db: db.db,
        settings: f.settings,
        bus: f.bus,
        startRun: async (occurrence) => {
          if (occurrence.workspaceId === f.workspace.id) started.push(occurrence);
        },
      });
    await makeDue(f.workspace.id);
    await dispatch();
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ taskId: automation.id });

    // A replay reads the stored delivery with its GitHub headers again. The
    // source is the workspace's, so members use it and admins manage it.
    const replayPath = `${f.sources}/${source.id}/deliveries/${deliveries.deliveries[1].id}/replay`;
    expect(
      (await f.app.request(replayPath, { method: "POST", headers: f.owner.headers })).status,
    ).toBe(403);
    const replay = await f.app.request(replayPath, { method: "POST", headers: f.service });
    expect(replay.status).toBe(201);
    const replayed = await f.json(replay);
    expect(replayed.delivery).toMatchObject({ status: "accepted" });
    expect(replayed.delivery.eventIds).toHaveLength(1);
    await makeDue(f.workspace.id);
    await dispatch();
    expect(started).toHaveLength(2);
  });

  test("a burst beyond what a replica records while GitHub waits is answered at once and recorded once", async () => {
    const f = await githubFixture(fakeGitHubApp(["pull_request"]), {
      // One installation's burst drains without waiting for an idle poll.
      intake: { inlineConcurrency: 1, inlineBudgetMs: 1_000, idlePollMs: 60_000 },
    });
    const installationId = installation();
    await f.bind(installationId, [641]);
    const { source } = await f.json(await f.addSource());
    const body = pullRequestOpened(installationId, 641);
    // An edit holds the source, so recording a delivery waits for it.
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    let locked!: () => void;
    const holds = new Promise<void>((resolve) => (locked = resolve));
    const edit = shared.admin.begin(async (tx) => {
      await tx`select id from event_sources where id = ${source.id} for update`;
      locked();
      await released;
    });
    await holds;
    const ids = Array.from({ length: 5 }, () => crypto.randomUUID());
    const sent = Date.now();
    const answers = await Promise.all(
      ids.map(async (id) => {
        const response = await f.app.request(
          "/v1/webhooks/github",
          signed(body, "pull_request", id),
        );
        return { status: response.status, after: Date.now() - sent, body: await response.json() };
      }),
    );
    // One records while GitHub waits, up to its budget; the rest are kept at once.
    expect(answers.map((answer) => answer.status)).toEqual([202, 202, 202, 202, 202]);
    expect(answers.every((answer) => answer.body.queued === true)).toBe(true);
    expect(answers.filter((answer) => answer.after < 800)).toHaveLength(4);
    expect(Math.max(...answers.map((answer) => answer.after))).toBeLessThan(3_000);
    release();
    await edit;
    const stop = f.intake!.start({ onVerified: async () => undefined });
    const recorded = async () => {
      const [row] = await shared.admin<{ deliveries: number; kept: number }[]>`
        select (select count(*)::int from event_deliveries where source_id = ${source.id}) as deliveries,
          (select count(*)::int from github_webhook_intake where delivery_id in ${shared.admin(ids)}) as kept`;
      return row!;
    };
    try {
      await waitFor(async () => {
        const now = await recorded();
        return now.deliveries === 5 && now.kept === 0;
      });
    } finally {
      await stop();
    }
    // GitHub sending one again records nothing new.
    const again = await f.app.request("/v1/webhooks/github", signed(body, "pull_request", ids[0]));
    expect(again.status).toBe(200);
    expect(await recorded()).toEqual({ deliveries: 5, kept: 0 });
    const [kept] = await shared.admin<{ duplicates: number }[]>`
      select sum(duplicate_count)::int as duplicates from event_deliveries where source_id = ${source.id}`;
    expect(kept!.duplicates).toBe(1);
  });

  test("a kept delivery that can't be read is given up without holding back the next one", async () => {
    const f = await githubFixture(fakeGitHubApp(["pull_request"]), {
      intake: { idlePollMs: 100 },
    });
    const installationId = installation();
    await f.bind(installationId, [644]);
    const { source } = await f.json(await f.addSource());
    const broken = crypto.randomUUID();
    const good = crypto.randomUUID();
    await shared.admin`
      insert into github_webhook_intake (delivery_id, installation_id, event, body, received_at, available_at)
      values
        (${broken}, ${installationId}, 'pull_request', convert_to('{not json', 'UTF8'), now(), now() - interval '1 second'),
        (${good}, ${installationId}, 'pull_request',
          convert_to(${pullRequestOpened(installationId, 644)}, 'UTF8'), now(), now())`;
    const stop = f.intake!.start({ onVerified: async () => undefined });
    try {
      await waitFor(async () => {
        const [row] = await shared.admin<{ deliveries: number; waiting: number }[]>`
          select (select count(*)::int from event_deliveries where source_id = ${source.id}) as deliveries,
            (select count(*)::int from github_webhook_intake
              where delivery_id in (${broken}, ${good}) and dead_at is null) as waiting`;
        return row!.deliveries === 1 && row!.waiting === 0;
      });
    } finally {
      await stop();
    }
    const kept = await shared.admin<
      { delivery_id: string; attempts: number; last_error: string }[]
    >`
      select delivery_id, attempts, last_error from github_webhook_intake
      where delivery_id in (${broken}, ${good})`;
    // Kept for an operator, after one try: an unreadable body never gets better.
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ delivery_id: broken, attempts: 1 });
    expect(kept[0]!.last_error.length).toBeGreaterThan(0);
  });

  test("a failing metrics sink doesn't hold back deliveries the processor claimed", async () => {
    const f = await githubFixture(fakeGitHubApp(["pull_request"]), {
      intake: {
        idlePollMs: 60_000,
        observability: {
          error: () => undefined,
          warn: () => undefined,
          incrementCounter: () => undefined,
          setGauge: () => {
            throw new Error("metrics sink down");
          },
        },
      },
    });
    const installationId = installation();
    await f.bind(installationId, [646]);
    const { source } = await f.json(await f.addSource());
    const id = crypto.randomUUID();
    await shared.admin`
      insert into github_webhook_intake (delivery_id, installation_id, event, body, received_at, available_at)
      values (${id}, ${installationId}, 'pull_request',
        convert_to(${pullRequestOpened(installationId, 646)}, 'UTF8'), now(), now())`;
    const stop = f.intake!.start({ onVerified: async () => undefined });
    try {
      // Recorded at once, not after the 60 s idle poll.
      await waitFor(
        async () => {
          const [row] = await shared.admin<{ count: number }[]>`
            select count(*)::int as count from event_deliveries where source_id = ${source.id}`;
          return row!.count === 1;
        },
        { timeoutMs: 10_000 },
      );
    } finally {
      await stop();
    }
  });

  test("a kept delivery that fails is retried for as long as GitHub keeps deliveries, then given up", async () => {
    const f = await githubFixture(fakeGitHubApp(["pull_request"]), {
      intake: { idlePollMs: 60_000 },
    });
    const installationId = installation();
    await f.bind(installationId, [645]);
    await f.addSource();
    const fresh = crypto.randomUUID();
    const stale = crypto.randomUUID();
    const requeued = crypto.randomUUID();
    const body = pullRequestOpened(installationId, 645);
    // GitHub keeps deliveries 3 days: one received 4 days ago and tried 11
    // times is past it; one an operator requeued (attempts 0) is tried again.
    await shared.admin`
      insert into github_webhook_intake
        (delivery_id, installation_id, event, body, received_at, available_at, attempts)
      values
        (${fresh}, ${installationId}, 'pull_request', convert_to(${body}, 'UTF8'), now(), now(), 0),
        (${stale}, ${installationId}, 'pull_request', convert_to(${body}, 'UTF8'),
          now() - interval '4 days', now(), 11),
        (${requeued}, ${installationId}, 'pull_request', convert_to(${body}, 'UTF8'),
          now() - interval '4 days', now(), 0)`;
    const stop = f.intake!.start({
      onVerified: async () => {
        throw new Error("handler down");
      },
    });
    const rows = async () =>
      await shared.admin<
        { delivery_id: string; attempts: number; dead: boolean; last_error: string | null }[]
      >`
        select delivery_id, attempts, dead_at is not null as dead, last_error
        from github_webhook_intake where delivery_id in (${fresh}, ${stale}, ${requeued})
        order by delivery_id = ${stale} desc, delivery_id = ${requeued} desc`;
    try {
      await waitFor(async () => (await rows()).every((row) => row.last_error !== null));
    } finally {
      await stop();
    }
    const [given, again, retried] = await rows();
    expect(given).toMatchObject({ delivery_id: stale, attempts: 12, dead: true });
    expect(again).toMatchObject({ delivery_id: requeued, attempts: 1, dead: false });
    expect(retried).toMatchObject({ delivery_id: fresh, attempts: 1, dead: false });
    expect(retried!.last_error).toContain("handler down");
  });

  test("within its budget a delivery is recorded while GitHub waits, as before", async () => {
    const f = await githubFixture(fakeGitHubApp(["pull_request"]), {
      intake: { inlineConcurrency: 1, inlineBudgetMs: 5_000 },
    });
    const installationId = installation();
    await f.bind(installationId, [642]);
    await f.addSource();
    const id = crypto.randomUUID();
    const response = await f.app.request(
      "/v1/webhooks/github",
      signed(pullRequestOpened(installationId, 642), "pull_request", id),
    );
    expect(response.status).toBe(200);
    expect(await f.json(response)).toEqual({ deliveries: 1 });
    const [kept] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from github_webhook_intake where delivery_id = ${id}`;
    expect(kept!.count).toBe(0);
  });

  test("without the intake table every delivery is recorded while GitHub waits, as before", async () => {
    // A database before migration 2112.
    const missing = Object.assign(new Error('relation "github_webhook_intake" does not exist'), {
      code: "42P01",
    });
    const before = {
      execute: async () => {
        throw missing;
      },
    } as unknown as GitHubWebhookIntakeOptions["queueDb"];
    const f = await githubFixture(fakeGitHubApp(["pull_request"]), {
      intake: { queueDb: before, inlineConcurrency: 0 },
    });
    const installationId = installation();
    await f.bind(installationId, [643]);
    await f.addSource();
    const answers = await Promise.all(
      [1, 2, 3].map(async () => {
        const response = await f.app.request(
          "/v1/webhooks/github",
          signed(pullRequestOpened(installationId, 643), "pull_request"),
        );
        return [response.status, await response.json()];
      }),
    );
    expect(answers).toEqual([
      [200, { deliveries: 1 }],
      [200, { deliveries: 1 }],
      [200, { deliveries: 1 }],
    ]);
  });

  test("the source follows the workspace's GitHub connection", async () => {
    const f = await githubFixture(fakeGitHubApp(["pull_request"]));
    const first = installation();
    const second = installation();
    await f.bind(first, [701]);
    const { source } = await f.json(await f.addSource());
    await f.bind(second, [801]);
    const deliver = async (installationId: number, repositoryId: number) =>
      (await f.json(
        await f.app.request(
          "/v1/webhooks/github",
          signed(pullRequestOpened(installationId, repositoryId), "pull_request"),
        ),
      )) as { deliveries: number };
    expect(await deliver(second, 801)).toEqual({ deliveries: 1 });
    expect(await deliver(first, 701)).toEqual({ deliveries: 1 });

    await deleteGitHubInstallationBinding(db.db, {
      accountId: f.workspace.accountId,
      workspaceId: f.workspace.id,
      installationId: first,
      eventRouteSecret: eventRouteSecret(f.settings),
    });
    expect(await deliver(first, 701)).toEqual({ deliveries: 0 });
    const routes = await shared.admin`select external_key from event_ingress_routes
      where source_id = ${source.id} order by external_key`;
    // The route table has no tenant RLS, so it keeps a keyed hash, never the installation.
    expect(routes.map((route) => route.external_key)).toEqual([
      githubInstallationRouteKey(eventRouteSecret(f.settings)!, second),
    ]);
    expect(routes[0]!.external_key).toMatch(/^[0-9a-f]{64}$/);

    // Adding the source again recomputes lost routes.
    await shared.admin`delete from event_ingress_routes where source_id = ${source.id}`;
    expect(await deliver(second, 801)).toEqual({ deliveries: 0 });
    expect((await f.addSource()).status).toBe(201);
    expect(await deliver(second, 801)).toEqual({ deliveries: 1 });
  });

  test("installation webhooks keep the workspace's repositories in line with GitHub", async () => {
    const installationId = installation();
    const github = { repositoryIds: [601, 602], suspended: false, listCalls: 0 };
    const repository = (id: number) => ({
      id,
      installationId,
      fullName: `acme/repo-${id}`,
      name: `repo-${id}`,
      private: true,
      htmlUrl: `https://github.com/acme/repo-${id}`,
      cloneUrl: `https://github.com/acme/repo-${id}.git`,
      defaultBranch: "main",
      accountLogin: "acme",
      accountType: "Organization",
    });
    // Event triggers are off: the App's installation events still apply.
    const f = await githubFixture(
      {
        api: {
          ...fakeGitHubApp([]).api,
          getInstallation: async ({ installationId: requested }) =>
            requested === installationId
              ? {
                  installationId,
                  accountId: 9001,
                  accountLogin: "acme",
                  accountType: "Organization",
                  suspended: github.suspended,
                }
              : null,
          listRepositories: async () => {
            github.listCalls += 1;
            return github.repositoryIds.map(repository);
          },
        },
      },
      { enabled: false },
    );
    await f.bind(installationId, [601, 602]);
    const allowed = async () =>
      (await listGitHubInstallationAccessForWorkspace(db.db, f.workspace.id))
        .find((binding) => binding.installationId === installationId)!
        .repositoryIds.sort((left, right) => left - right);
    const deliver = async (event: string, payload: Record<string, unknown>, secret?: string) => {
      const response = await f.app.request(
        "/v1/webhooks/github",
        signed(
          JSON.stringify({ installation: { id: installationId }, ...payload }),
          event,
          crypto.randomUUID(),
          secret,
        ),
      );
      await settleGitHubInstallationRepositorySyncs();
      return response;
    };

    // A removal applies before GitHub is answered.
    github.repositoryIds = [601];
    const removed = await f.app.request(
      "/v1/webhooks/github",
      signed(
        JSON.stringify({
          action: "removed",
          installation: { id: installationId },
          repository_selection: "selected",
          repositories_added: [],
          repositories_removed: [{ id: 602 }],
        }),
        "installation_repositories",
      ),
    );
    expect(removed.status).toBe(200);
    expect(await allowed()).toEqual([601]);
    await settleGitHubInstallationRepositorySyncs();

    // An addition is read from GitHub, never taken from the delivery.
    github.repositoryIds = [601, 603];
    expect(
      (
        await deliver("installation_repositories", {
          action: "added",
          repository_selection: "selected",
          repositories_added: [{ id: 603 }, { id: 999 }],
          repositories_removed: [],
        })
      ).status,
    ).toBe(200);
    expect(await allowed()).toEqual([601, 603]);

    // A forged delivery changes nothing.
    github.repositoryIds = [601];
    expect(
      (
        await deliver(
          "installation_repositories",
          { action: "removed", repositories_removed: [{ id: 603 }] },
          "not-the-secret",
        )
      ).status,
    ).toBe(401);
    expect(await allowed()).toEqual([601, 603]);

    // "All repositories" now: every repository, including one created later.
    github.repositoryIds = [601, 603, 604, 605];
    await deliver("installation_repositories", {
      action: "added",
      repository_selection: "all",
      repositories_added: [{ id: 604 }],
      repositories_removed: [],
    });
    expect(await allowed()).toEqual([601, 603, 604, 605]);
    github.repositoryIds = [601, 603, 604, 605, 606];
    await deliver("repository", { action: "created", repository: { id: 606 } });
    expect(await allowed()).toEqual([601, 603, 604, 605, 606]);
    github.repositoryIds = [601, 603, 604, 606];
    await deliver("repository", { action: "deleted", repository: { id: 605 } });
    expect(await allowed()).toEqual([601, 603, 604, 606]);

    // Suspension leaves the list for when the installation returns; the
    // binding is unusable through its live lifecycle check meanwhile.
    github.suspended = true;
    const callsBeforeSuspend = github.listCalls;
    await deliver("installation", { action: "unsuspend" });
    expect(github.listCalls).toBe(callsBeforeSuspend);
    expect(await allowed()).toEqual([601, 603, 604, 606]);
    github.suspended = false;

    // An uninstalled App removes everything at once.
    await deliver("installation", { action: "deleted" });
    expect(await allowed()).toEqual([]);
  });

  function githubRepository(installationId: number, id: number) {
    return {
      id,
      installationId,
      fullName: `acme/repo-${id}`,
      name: `repo-${id}`,
      private: true,
      htmlUrl: `https://github.com/acme/repo-${id}`,
      cloneUrl: `https://github.com/acme/repo-${id}.git`,
      defaultBranch: "main",
      accountLogin: "acme",
      accountType: "Organization",
    };
  }

  async function allowedRepositories(workspaceId: string, installationId: number) {
    return (await listGitHubInstallationAccessForWorkspace(db.db, workspaceId))
      .find((binding) => binding.installationId === installationId)!
      .repositoryIds.sort((left, right) => left - right);
  }

  test("a removed repository stays removed while GitHub's list still names it", async () => {
    const installationId = installation();
    // GitHub's list lags its own webhook: it still names 602 after removing it.
    const github = { repositoryIds: [601, 602] };
    const f = await githubFixture(
      {
        api: {
          ...fakeGitHubApp([]).api,
          getInstallation: async () => ({
            installationId,
            accountId: 9001,
            accountLogin: "acme",
            accountType: "Organization",
            suspended: false,
          }),
          listRepositories: async () =>
            github.repositoryIds.map((id) => githubRepository(installationId, id)),
        },
      },
      { enabled: false },
    );
    await f.bind(installationId, [601, 602]);
    const deliver = async (payload: Record<string, unknown>) => {
      const response = await f.app.request(
        "/v1/webhooks/github",
        signed(
          JSON.stringify({ installation: { id: installationId }, ...payload }),
          "installation_repositories",
        ),
      );
      expect(response.status).toBe(200);
      await settleGitHubInstallationRepositorySyncs();
    };

    await deliver({
      action: "removed",
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [{ id: 602 }],
    });
    // The resync the removal started read 602 again and did not restore it.
    expect(await allowedRepositories(f.workspace.id, installationId)).toEqual([601]);

    // An "added" delivery may arrive out of order with the removal: within the
    // hold window the repository stays out.
    await deliver({
      action: "added",
      repository_selection: "selected",
      repositories_added: [{ id: 602 }],
      repositories_removed: [],
    });
    expect(await allowedRepositories(f.workspace.id, installationId)).toEqual([601]);

    // GitHub's list still names it, so the installation is read again when
    // the hold ends, and it shows up without another webhook.
    setSystemTime(new Date(Date.now() + GITHUB_REMOVED_REPOSITORY_HOLD_MS + 2_000));
    try {
      expect(runPendingGitHubInstallationRepositoryResyncs()).toBeGreaterThanOrEqual(1);
      await settleGitHubInstallationRepositorySyncs();
      expect(await allowedRepositories(f.workspace.id, installationId)).toEqual([601, 602]);
      // Nothing is held any more: no further read is scheduled for it.
      expect(runPendingGitHubInstallationRepositoryResyncs()).toBe(0);
    } finally {
      setSystemTime();
    }
  });

  test("an empty list GitHub cannot confirm leaves the workspace's repositories alone", async () => {
    const installationId = installation();
    let listCalls = 0;
    // A host that cannot report the installation, and answers a failure with
    // an empty list.
    const f = await githubFixture(
      {
        api: {
          ...fakeGitHubApp([]).api,
          listRepositories: async () => {
            listCalls += 1;
            return [];
          },
        },
      },
      { enabled: false },
    );
    await f.bind(installationId, [611, 612]);
    const response = await f.app.request(
      "/v1/webhooks/github",
      signed(
        JSON.stringify({
          action: "added",
          installation: { id: installationId },
          repository_selection: "all",
          repositories_added: [{ id: 613 }],
          repositories_removed: [],
        }),
        "installation_repositories",
      ),
    );
    expect(response.status).toBe(200);
    await settleGitHubInstallationRepositorySyncs();
    expect(listCalls).toBe(1);
    expect(await allowedRepositories(f.workspace.id, installationId)).toEqual([611, 612]);
  });

  test("with event triggers off, the App's webhook is still answered", async () => {
    const installationId = installation();
    const f = await githubFixture(fakeGitHubApp(["pull_request"]), { enabled: false });
    await f.bind(installationId, [621]);
    const response = await f.app.request(
      "/v1/webhooks/github",
      signed(pullRequestOpened(installationId, 621), "pull_request"),
    );
    expect(response.status).toBe(200);
    expect(await f.json(response)).toEqual({ deliveries: 0 });
  });

  test("with event triggers off, a forged removal or uninstall changes nothing", async () => {
    const installationId = installation();
    const f = await githubFixture(fakeGitHubApp([]), { enabled: false });
    await f.bind(installationId, [641, 642]);
    const removal = JSON.stringify({
      action: "removed",
      installation: { id: installationId },
      repository_selection: "selected",
      repositories_added: [],
      repositories_removed: [{ id: 642 }],
    });
    const uninstall = JSON.stringify({ action: "deleted", installation: { id: installationId } });
    const forged = [
      signed(removal, "installation_repositories", crypto.randomUUID(), "not-the-secret"),
      signed(uninstall, "installation", crypto.randomUUID(), "not-the-secret"),
    ];
    const { "x-hub-signature-256": _signature, ...unsignedHeaders } = signed(
      uninstall,
      "installation",
    ).headers;
    const unsigned = { method: "POST", headers: unsignedHeaders, body: uninstall };
    for (const request of [...forged, unsigned]) {
      const response = await f.app.request("/v1/webhooks/github", request);
      expect(response.status).toBe(401);
    }
    await settleGitHubInstallationRepositorySyncs();
    expect(await allowedRepositories(f.workspace.id, installationId)).toEqual([641, 642]);
  });

  describe("deliveries over 1 MiB", () => {
    const GITHUB_MAX_BYTES = 25 * 1024 * 1024;

    /** A pull request delivery of exactly `bytes`, nearly all of it a field nothing reads. */
    function largePullRequest(installationId: number, repositoryId: number, bytes: number): string {
      const payload = JSON.parse(pullRequestOpened(installationId, repositoryId));
      const padded = (length: number) =>
        JSON.stringify({ ...payload, enterprise: { description: "x".repeat(length) } });
      return padded(bytes - padded(0).length);
    }

    const post = async (f: Awaited<ReturnType<typeof githubFixture>>, request: RequestInit) =>
      await f.app.request("/v1/webhooks/github", request);
    /** As GitHub sends it: with its size. */
    const sized = (request: ReturnType<typeof signed>) => ({
      ...request,
      headers: {
        ...request.headers,
        "content-length": String(Buffer.byteLength(request.body)),
      },
    });
    const stored = async (workspaceId: string) =>
      await shared.admin<
        {
          id: string;
          status: string;
          body: string | null;
          body_bytes: number;
          dedupe_key: string;
          duplicate_count: number;
        }[]
      >`select id, status, convert_from(body, 'UTF8') as body, body_bytes, dedupe_key, duplicate_count
        from event_deliveries where workspace_id = ${workspaceId} order by received_at`;

    test("are recorded for every workspace without what isn't read, once, and replay", async () => {
      const github = fakeGitHubApp(["pull_request"]);
      const f = await githubFixture(github);
      const installationId = installation();
      await f.bind(installationId, [651]);
      const { source } = await f.json(await f.addSource());
      const second = await githubFixture(github);
      await second.bind(installationId, [651], f.settings);
      expect((await second.addSource(f.app)).status).toBe(201);

      const id = crypto.randomUUID();
      const request = sized(
        signed(largePullRequest(installationId, 651, 1_500_000), "pull_request", id),
      );
      const response = await post(f, request);
      expect(response.status).toBe(200);
      expect(await f.json(response)).toEqual({ deliveries: 2 });
      // GitHub sending it again, or without its size, records nothing new.
      expect((await post(f, signed(request.body, "pull_request", id))).status).toBe(200);
      for (const workspace of [f.workspace, second.workspace]) {
        const [row, ...others] = await stored(workspace.id);
        expect(others).toEqual([]);
        expect(row).toMatchObject({
          status: "accepted",
          dedupe_key: `github:${id}`,
          duplicate_count: 1,
        });
        expect(row!.body_bytes).toBeLessThan(2_000);
        expect(JSON.parse(row!.body!)).toMatchObject({
          action: "opened",
          installation: { id: installationId },
          pull_request: { number: 7, title: "Add retries" },
        });
      }

      const [row] = await stored(f.workspace.id);
      const replay = await f.app.request(`${f.sources}/${source.id}/deliveries/${row!.id}/replay`, {
        method: "POST",
        headers: f.service,
      });
      expect(replay.status).toBe(201);
      const { events } = await f.json(
        await f.app.request(`${f.sources}/${source.id}/events`, { headers: f.service }),
      );
      expect(events).toHaveLength(2);
      const read = ({ type, summary, data }: Record<string, unknown>) => ({ type, summary, data });
      expect(read(events[1])).toMatchObject({
        type: "pull_request.opened",
        summary: "Pull request opened: acme/api#7 Add retries",
      });
      expect(read(events[0])).toEqual(read(events[1]));
    });

    test("are taken up to GitHub's cap, and only with a signature that fits", async () => {
      const f = await githubFixture(fakeGitHubApp(["pull_request"]));
      const installationId = installation();
      await f.bind(installationId, [652]);
      expect((await f.addSource()).status).toBe(201);
      const cap = largePullRequest(installationId, 652, GITHUB_MAX_BYTES);
      expect((await post(f, sized(signed(cap, "pull_request")))).status).toBe(200);
      expect(await stored(f.workspace.id)).toHaveLength(1);

      const over = await post(f, sized(signed(`${cap} `, "pull_request")));
      expect(over.status).toBe(413);
      const body = largePullRequest(installationId, 652, 1_500_000);
      const forged = await post(f, sized(signed(body, "pull_request", undefined, "not-it")));
      expect(forged.status).toBe(401);
      const { "x-hub-signature-256": _, ...unsigned } = sized(signed(body, "pull_request")).headers;
      expect((await post(f, { method: "POST", headers: unsigned, body })).status).toBe(413);
      expect(await stored(f.workspace.id)).toHaveLength(1);
    });

    test("are kept reduced when a burst is recorded in the background", async () => {
      const f = await githubFixture(fakeGitHubApp(["pull_request"]), {
        intake: { inlineConcurrency: 0, idlePollMs: 60_000 },
      });
      const installationId = installation();
      await f.bind(installationId, [653]);
      expect((await f.addSource()).status).toBe(201);
      const id = crypto.randomUUID();
      const body = largePullRequest(installationId, 653, 1_500_000);
      expect((await post(f, sized(signed(body, "pull_request", id)))).status).toBe(202);
      const [kept] = await shared.admin<{ bytes: number }[]>`
        select octet_length(body) as bytes from github_webhook_intake where delivery_id = ${id}`;
      expect(kept!.bytes).toBeLessThan(2_000);
      const stop = f.intake!.start({ onVerified: async () => undefined });
      try {
        await waitFor(async () => (await stored(f.workspace.id)).length === 1);
      } finally {
        await stop();
      }
      expect((await stored(f.workspace.id))[0]).toMatchObject({
        status: "accepted",
        dedupe_key: `github:${id}`,
        body_bytes: kept!.bytes,
      });
    });

    test("without a delivery id are told apart by the whole body", async () => {
      const f = await githubFixture(fakeGitHubApp(["pull_request"]));
      const installationId = installation();
      await f.bind(installationId, [654]);
      expect((await f.addSource()).status).toBe(201);
      const send = async (bytes: number) => {
        const { "x-github-delivery": _, ...headers } = signed(
          largePullRequest(installationId, 654, bytes),
          "pull_request",
        ).headers;
        const body = largePullRequest(installationId, 654, bytes);
        expect((await post(f, { method: "POST", headers, body })).status).toBe(200);
      };
      // They differ only in what isn't read.
      await send(1_500_000);
      await send(1_500_000);
      await send(1_500_001);
      expect((await stored(f.workspace.id)).map((row) => row.duplicate_count)).toEqual([1, 0]);
    });

    test("that stay large when reduced are recorded without a body to replay", async () => {
      const f = await githubFixture(fakeGitHubApp(["pull_request"]));
      const installationId = installation();
      await f.bind(installationId, [655]);
      const { source } = await f.json(await f.addSource());
      const payload = JSON.parse(pullRequestOpened(installationId, 655));
      payload.pull_request.labels = Array.from({ length: 40 }, (_, index) => ({
        name: `${index}${"l".repeat(60_000)}`,
      }));
      const response = await post(f, sized(signed(JSON.stringify(payload), "pull_request")));
      expect(response.status).toBe(200);
      const [row] = await stored(f.workspace.id);
      expect(row).toMatchObject({ status: "accepted", body: null });
      expect(row!.body_bytes).toBeGreaterThan(1024 * 1024);
      const replay = await f.app.request(`${f.sources}/${source.id}/deliveries/${row!.id}/replay`, {
        method: "POST",
        headers: f.service,
      });
      expect(replay.status).toBe(409);
    });

    test("that remove repositories from the installation still remove them", async () => {
      const f = await githubFixture(fakeGitHubApp([]));
      const installationId = installation();
      await f.bind(installationId, [656, 657, 658]);
      const body = JSON.stringify({
        action: "removed",
        installation: { id: installationId },
        repository_selection: "selected",
        repositories_removed: [
          { id: 657, full_name: "x".repeat(1_500_000) },
          { id: 658, full_name: "acme/repo-658" },
        ],
      });
      expect((await post(f, sized(signed(body, "installation_repositories")))).status).toBe(200);
      expect(await allowedRepositories(f.workspace.id, installationId)).toEqual([656]);
      await settleGitHubInstallationRepositorySyncs();
    });

    test("are still refused by other webhook routes", async () => {
      const f = await fixture({ enabled: true });
      const { source, signingSecret } = await f.json(
        await f.app.request(f.sources, {
          method: "POST",
          headers: f.owner.headers,
          body: JSON.stringify({ kind: "webhook", adapter: "standard", name: "Orders" }),
        }),
      );
      const body = JSON.stringify({ type: "order.created", note: "x".repeat(1_500_000) });
      const response = await f.deliver(source.webhookUrl, signingSecret, body);
      expect(response.status).toBe(413);
    });
  });

  test("an event that removes a repository still reaches the workspace's GitHub source", async () => {
    const installationId = installation();
    const f = await githubFixture(fakeGitHubApp(["pull_request", "repository"]));
    await f.bind(installationId, [631, 632]);
    expect((await f.addSource()).status).toBe(201);
    const response = await f.app.request(
      "/v1/webhooks/github",
      signed(
        JSON.stringify({
          action: "deleted",
          installation: { id: installationId },
          repository: {
            id: 632,
            name: "repo-632",
            full_name: "acme/repo-632",
            owner: { login: "acme" },
          },
          sender: { login: "octocat", type: "User" },
        }),
        "repository",
      ),
    );
    expect(response.status).toBe(200);
    expect(await f.json(response)).toEqual({ deliveries: 1 });
    expect(await allowedRepositories(f.workspace.id, installationId)).toEqual([631]);
  });

  test("an App that sends its webhooks elsewhere is left alone", async () => {
    const github = fakeGitHubApp(["pull_request"], "https://ci.example/hooks/github");
    const f = await githubFixture(github);
    await f.bind(installation(), [901]);
    const refused = await f.addSource();
    expect(refused.status).toBe(409);
    const message = await refused.text();
    expect(message).toContain("https://ci.example/hooks/github");
    expect(message).toContain("https://opengeni.example/v1/webhooks/github");
    expect(github.setUrls).toEqual([]);
  });

  test("deliveries GitHub could not make during an outage are asked for again and stored once", async () => {
    const f = await githubFixture(fakeGitHubApp(["pull_request"]));
    const installationId = installation();
    await f.bind(installationId, [631]);
    const { source } = await f.json(await f.addSource());
    const automation = await f.json(
      await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId: source.id, eventTypes: ["pull_request.opened"] }],
      }),
    );
    const body = pullRequestOpened(installationId, 631);
    const lost = crypto.randomUUID();
    const refused = crypto.randomUUID();
    const now = Date.now();
    // While Opengeni was down GitHub got no answer for one delivery; another
    // was refused, which asking again can't fix.
    const attempts = [
      {
        attemptId: "3859604931728113701",
        guid: lost,
        deliveredAt: new Date(now - 4 * 60_000),
        statusCode: 0,
        redelivery: false,
      },
      {
        attemptId: "3859604931728113702",
        guid: refused,
        deliveredAt: new Date(now - 3 * 60_000),
        statusCode: 400,
        redelivery: false,
      },
    ];
    const redelivered: string[] = [];
    let receiverUrl = "https://opengeni.example/v1/webhooks/github";
    const port: GitHubWebhookRedeliveryPort = {
      appId: `app-${crypto.randomUUID()}`,
      getWebhookUrl: async () => receiverUrl,
      listAttempts: async () => ({
        // `id` rounded past 2^53, as `response.json()` parses it.
        attempts: [...attempts]
          .sort((a, b) => b.deliveredAt.getTime() - a.deliveredAt.getTime())
          .map((attempt) => ({ ...attempt, id: Number(attempt.attemptId) })),
        nextCursor: null,
      }),
      redeliver: async (attemptId) => {
        throw new Error(`redelivery by a rounded id: ${attemptId}`);
      },
      // GitHub sends the delivery again with its original id, and records the attempt.
      redeliverExact: async (attemptId) => {
        redelivered.push(attemptId);
        const attempt = attempts.find((candidate) => candidate.attemptId === attemptId)!;
        const response = await f.app.request(
          "/v1/webhooks/github",
          signed(body, "pull_request", attempt.guid),
        );
        attempts.push({
          attemptId: String(3_859_604_931_728_113_700n + BigInt(attempts.length + 1)),
          guid: attempt.guid,
          deliveredAt: new Date(),
          statusCode: response.status,
          redelivery: true,
        });
      },
    };
    const reconcile = async () => {
      await shared.admin`update github_webhook_reconciliations
        set next_run_at = now() - interval '1 second' where app_id = ${port.appId}`;
      return await reconcileGitHubWebhookDeliveries({
        db: db.db,
        settings: f.settings,
        github: port,
      });
    };
    const stored = async () =>
      (
        await f.json(
          await f.app.request(`${f.sources}/${source.id}/events`, { headers: f.owner.headers }),
        )
      ).events.length as number;

    expect(await reconcile()).toMatchObject({
      ran: true,
      redelivered: 1,
      unsettled: 1,
      caughtUp: true,
    });
    expect(redelivered).toEqual(["3859604931728113701"]);
    expect(await stored()).toBe(1);
    // Another replica can't run a pass while this one's is due later.
    expect(
      await reconcileGitHubWebhookDeliveries({ db: db.db, settings: f.settings, github: port }),
    ).toEqual({ ran: false });
    // The next pass sees it delivered and leaves everything alone.
    expect(await reconcile()).toMatchObject({
      ran: true,
      redelivered: 0,
      unsettled: 0,
      caughtUp: true,
    });
    expect(redelivered).toEqual(["3859604931728113701"]);
    // GitHub sending it once more by itself is still one event.
    await f.app.request("/v1/webhooks/github", signed(body, "pull_request", lost));
    expect(await stored()).toBe(1);
    const [queued] =
      await shared.admin`select count(*)::int as count from scheduled_task_event_inbox
      where task_id = ${automation.id}`;
    expect(queued!.count).toBe(1);

    // While the App sends its webhooks elsewhere, its failures are not ours to repeat.
    receiverUrl = "https://ci.example/hooks/github";
    attempts.push({
      attemptId: String(3_859_604_931_728_113_700n + BigInt(attempts.length + 1)),
      guid: crypto.randomUUID(),
      deliveredAt: new Date(Date.now() - 4 * 60_000),
      statusCode: 502,
      redelivery: false,
    });
    expect(await reconcile()).toMatchObject({
      ran: true,
      redelivered: 0,
      unsettled: 0,
      caughtUp: true,
    });
    expect(redelivered).toEqual(["3859604931728113701"]);
  });

  test("a deployment with a separate webhook address gives that address out", async () => {
    const github = fakeGitHubApp(["pull_request"]);
    const f = await githubFixture(github, {
      webhookBaseUrl: "https://hooks.opengeni.example:8443",
    });
    await f.bind(installation(), [951]);
    expect((await f.addSource()).status).toBe(201);
    expect(github.setUrls).toEqual(["https://hooks.opengeni.example:8443/v1/webhooks/github"]);

    const created = await f.app.request(f.sources, {
      method: "POST",
      headers: f.owner.headers,
      body: JSON.stringify({ kind: "webhook", adapter: "standard", name: "Orders" }),
    });
    expect(created.status).toBe(201);
    const { source } = await f.json(created);
    expect(source.webhookUrl).toStartWith(
      "https://hooks.opengeni.example:8443/v1/webhooks/events/",
    );
  });
});

describe("Gmail event sources", () => {
  const MAILBOX = "owner@example.com";
  const TOKEN = "gmail-access-token";
  const GMAIL = "https://gmail.googleapis.com/gmail/v1/users/me";
  const GMAIL_MCP = "https://gmailmcp.googleapis.com/mcp/v1";
  const CALENDAR_MCP = "https://calendarmcp.googleapis.com/mcp/v1";
  const NANGO_SECRET = "nango-secret-test";
  const NANGO_CONNECTION = "nango-connection-owner";
  const NANGO_CONNECTION_AGAIN = "nango-connection-owner-again";

  type FakeMessage = {
    id: string;
    historyId: number;
    from: string;
    subject: string;
    messageId?: string;
    labels?: string[];
    deleted?: boolean;
  };

  /** Gmail's REST API for one mailbox: profile, inbox history and message metadata. */
  function fakeGmail() {
    let history = 100;
    let expiredBefore = 0;
    let revoked = false;
    /** History pages without records that follow the first page. */
    let emptyPages = 0;
    /** The mailbox Gmail reports through the Nango proxy, when not the fixture's. */
    let nangoProfile: string | null = null;
    const messages: FakeMessage[] = [];
    const requests: string[] = [];
    /** Requests that came through the Nango proxy, and anything else seen. */
    const proxied: string[] = [];
    const elsewhere: string[] = [];
    const reply = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      let url = new URL(input instanceof Request ? input.url : String(input));
      const headers = new Headers(init?.headers);
      // Nango's proxy: the provider path under /proxy, its origin in a header.
      const viaNango = url.origin === "https://api.nango.dev" && url.pathname.startsWith("/proxy/");
      if (viaNango && headers.get("base-url-override") === "https://gmail.googleapis.com") {
        url = new URL(`https://gmail.googleapis.com${url.pathname.slice(6)}${url.search}`);
      }
      if (!url.toString().startsWith(GMAIL)) {
        elsewhere.push(url.toString());
        return reply(404, {});
      }
      const path = url.pathname.replace("/gmail/v1/users/me", "");
      requests.push(path);
      if (viaNango) proxied.push(path);
      const signedIn = viaNango
        ? headers.get("authorization") === `Bearer ${NANGO_SECRET}` &&
          [NANGO_CONNECTION, NANGO_CONNECTION_AGAIN].includes(headers.get("connection-id") ?? "") &&
          headers.get("provider-config-key") === "google-mail"
        : headers.get("authorization") === `Bearer ${TOKEN}`;
      if (revoked || !signedIn) {
        return reply(401, { error: { message: "Invalid Credentials", status: "UNAUTHENTICATED" } });
      }
      if (path === "/profile") {
        return reply(200, {
          emailAddress: (viaNango ? nangoProfile : null) ?? MAILBOX,
          historyId: String(history),
        });
      }
      if (path === "/history") {
        const start = Number(url.searchParams.get("startHistoryId"));
        expect(url.searchParams.get("labelId")).toBe("INBOX");
        expect(url.searchParams.get("historyTypes")).toBe("messageAdded");
        if (start < expiredBefore) {
          return reply(404, {
            error: { message: "Requested entity was not found.", errors: [{ reason: "notFound" }] },
          });
        }
        const added = messages.filter(
          (message) => message.historyId > start && (message.labels ?? ["INBOX"]).includes("INBOX"),
        );
        const page = Number(url.searchParams.get("pageToken") ?? 0);
        return reply(200, {
          ...(added.length > 0 && page < emptyPages ? { nextPageToken: String(page + 1) } : {}),
          history: (page === 0 ? added : []).map((message) => ({
            id: String(message.historyId),
            messagesAdded: [
              {
                message: {
                  id: message.id,
                  threadId: `thread-${message.id}`,
                  labelIds: message.labels ?? ["INBOX", "UNREAD"],
                },
              },
            ],
          })),
          historyId: String(history),
        });
      }
      const id = /^\/messages\/([^/]+)$/u.exec(path)?.[1];
      const message = messages.find((candidate) => candidate.id === id);
      if (!message || message.deleted) return reply(404, { error: { message: "Not Found" } });
      expect(url.searchParams.get("format")).toBe("metadata");
      expect(url.searchParams.getAll("metadataHeaders")).toContain("Message-ID");
      return reply(200, {
        id: message.id,
        threadId: `thread-${message.id}`,
        labelIds: message.labels ?? ["INBOX", "UNREAD"],
        snippet: `About ${message.subject}`,
        internalDate: String(Date.parse("2026-10-20T10:00:00Z") + message.historyId * 1000),
        payload: {
          headers: [
            { name: "From", value: message.from },
            { name: "To", value: MAILBOX },
            { name: "Subject", value: message.subject },
            ...(message.messageId ? [{ name: "Message-ID", value: message.messageId }] : []),
          ],
        },
      });
    }) as typeof fetch;
    return {
      fetch,
      requests,
      proxied,
      elsewhere,
      receive(from: string, subject: string, extra: Partial<FakeMessage> = {}) {
        history += 1;
        const message = { id: `msg-${history}`, historyId: history, from, subject, ...extra };
        messages.push(message);
        return message;
      },
      expireHistory() {
        expiredBefore = history;
      },
      revoke(value: boolean) {
        revoked = value;
      },
      followWithEmptyPages(count: number) {
        emptyPages = count;
      },
      nangoSignsInAs(mailbox: string | null) {
        nangoProfile = mailbox;
      },
    };
  }

  /** Serve `key` natively or through Nango, deployment-wide (only fixtures with a Nango key read it). */
  async function switchBackend(key: "gmail" | "google-calendar", backend: "nango" | "native") {
    const providerConfigKey = key === "gmail" ? "google-mail" : "google-calendar";
    await shared.admin`insert into integration_backend_revisions
        (integration_key, backend, nango_provider_config_key, enabled, changed_by, reason)
      values (${key}, ${backend}, ${backend === "nango" ? providerConfigKey : null}, true,
        'test', 'event sources test')`;
    integrationBackendSettingsCache.invalidate();
  }

  async function gmailFixture(options: { nango?: boolean } = {}) {
    const gmail = fakeGmail();
    const f = await fixture({
      enabled: true,
      mcpServers: [
        {
          id: "gmail",
          name: "Gmail",
          url: GMAIL_MCP,
          connectionRef: {
            providerDomain: "gmailmcp.googleapis.com",
            kind: "oauth2",
            subjectScope: "subject",
          },
        },
        ...(options.nango
          ? [
              {
                id: "google-calendar",
                name: "Google Calendar",
                url: CALENDAR_MCP,
                connectionRef: {
                  providerDomain: "calendarmcp.googleapis.com",
                  kind: "oauth2" as const,
                  subjectScope: "subject" as const,
                },
              },
            ]
          : []),
      ],
      eventSourceFetch: gmail.fetch,
      ...(options.nango ? { nangoSecretKey: NANGO_SECRET } : {}),
    });
    const connect = async (subjectId: string, mailbox = MAILBOX) =>
      await createConnection(db.db, {
        accountId: f.workspace.accountId,
        workspaceId: f.workspace.id,
        subjectId,
        providerDomain: "gmailmcp.googleapis.com",
        kind: "oauth2",
        grantedScopes: [
          "https://www.googleapis.com/auth/gmail.readonly",
          "https://www.googleapis.com/auth/gmail.compose",
          "https://www.googleapis.com/auth/gmail.modify",
        ],
        credentialEncrypted: encryptEnvironmentValue(
          Buffer.from(f.settings.environmentsEncryptionKey!, "base64"),
          JSON.stringify({ access_token: TOKEN, token_type: "Bearer", mcp_url: GMAIL_MCP }),
        ),
        metadata: { gmailEmail: mailbox, mcpUrl: GMAIL_MCP },
        createdBySubjectId: subjectId,
      });
    /** A Gmail account connected through Nango, stored as Nango connections are. */
    const connectNango = async (
      subjectId: string,
      mailbox = MAILBOX,
      nangoConnectionId = NANGO_CONNECTION,
      integration: "gmail" | "google-calendar" = "gmail",
    ) => {
      const providerConfigKey = integration === "gmail" ? "google-mail" : "google-calendar";
      const mcpUrl = integration === "gmail" ? GMAIL_MCP : CALENDAR_MCP;
      return await createConnection(db.db, {
        accountId: f.workspace.accountId,
        workspaceId: f.workspace.id,
        subjectId,
        providerDomain: `nango:${integration}`,
        kind: "oauth2",
        grantedScopes:
          integration === "gmail"
            ? ["https://mail.google.com/"]
            : ["https://www.googleapis.com/auth/calendar"],
        credentialEncrypted: encryptEnvironmentValue(
          Buffer.from(f.settings.environmentsEncryptionKey!, "base64"),
          JSON.stringify({
            type: "nango",
            nangoConnectionId,
            providerConfigKey,
            integrationKey: integration,
          }),
        ),
        metadata: {
          mcpUrl,
          resource: mcpUrl,
          integrationBackend: "nango",
          nangoIntegrationKey: integration,
          nangoProviderConfigKey: providerConfigKey,
          nangoConnectionId,
          ...(integration === "gmail" ? { gmailEmail: mailbox } : {}),
          accountEmail: mailbox,
        },
        createdBySubjectId: subjectId,
      });
    };
    const createSource = async () =>
      await f.app.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify({ kind: "gmail" }),
      });
    const started: EventOccurrenceToStart[] = [];
    const pump = async () => {
      await shared.admin`update event_source_feeds
        set next_action_at = now() - interval '1 second', lease_until = null
        where workspace_id = ${f.workspace.id}`;
      await pumpDueEventSourceFeeds({
        db: db.db,
        settings: f.settings,
        bus: f.bus,
        fetch: gmail.fetch,
      });
    };
    const dispatch = async () => {
      await makeDue(f.workspace.id);
      await dispatchDueEventTriggers({
        db: db.db,
        settings: f.settings,
        bus: f.bus,
        startRun: async (occurrence) => {
          if (occurrence.workspaceId === f.workspace.id) started.push(occurrence);
        },
      });
    };
    const feed = async () =>
      (
        await shared.admin`select cursor, gap_pending, failures from event_source_feeds
          where workspace_id = ${f.workspace.id}`
      )[0];
    const automation = async (sourceId: string) => {
      const response = await f.createAutomation(f.owner.headers, {
        triggers: [
          {
            sourceId,
            eventTypes: ["message.received"],
            conditions: [
              { field: "data.from_address", op: "contains", value: "@customer.example" },
            ],
          },
        ],
      });
      expect(response.status).toBe(201);
      return await f.json(response);
    };
    const queued = async (taskId: string) =>
      Number(
        (
          await shared.admin`select count(*)::int as count from scheduled_task_event_inbox
            where task_id = ${taskId}`
        )[0]!.count,
      );
    const events = async (sourceId: string) =>
      (
        await f.json(
          await f.app.request(`${f.sources}/${sourceId}/events`, { headers: f.owner.headers }),
        )
      ).events as Array<Record<string, any>>;
    const task = async (id: string) =>
      await f.json(await f.app.request(`${f.tasks}/${id}`, { headers: f.owner.headers }));
    return {
      ...f,
      gmail,
      connect,
      connectNango,
      createSource,
      pump,
      dispatch,
      started,
      feed,
      automation,
      queued,
      events,
      task,
    };
  }

  test("a source is the owner's own mailbox, read with their Gmail connection", async () => {
    const f = await gmailFixture();
    const asService = await f.app.request(f.sources, {
      method: "POST",
      headers: f.service,
      body: JSON.stringify({ kind: "gmail" }),
    });
    expect(asService.status).toBe(422);
    const unconnected = await f.createSource();
    expect(unconnected.status).toBe(422);
    expect(await unconnected.text()).toContain("Connect your Gmail account first");

    await f.connect(f.owner.subjectId);
    const created = await f.createSource();
    expect(created.status).toBe(201);
    const { source } = await f.json(created);
    expect(source).toMatchObject({
      kind: "gmail",
      name: `Gmail (${MAILBOX})`,
      visibility: "private",
      ownerSubjectId: f.owner.subjectId,
      webhookUrl: null,
    });
    const again = await f.json(await f.createSource());
    expect(again.source.id).toBe(source.id);
    const shareAttempt = await f.app.request(`${f.sources}/${source.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ visibility: "workspace" }),
    });
    expect(shareAttempt.status).toBe(422);
    const hidden = await f.app.request(`${f.sources}/${source.id}`, { headers: f.other.headers });
    expect(hidden.status).toBe(404);
    const { eventTypes } = await f.json(
      await f.app.request(`${f.sources}/${source.id}/event-types`, { headers: f.owner.headers }),
    );
    expect(eventTypes.map((entry: any) => entry.type)).toEqual(["message.received"]);

    // Nothing listens yet, so the mailbox is not read.
    const before = f.gmail.requests.length;
    await f.pump();
    expect(f.gmail.requests.length).toBe(before);
    expect(await f.feed()).toMatchObject({ cursor: null });
  });

  test("a connected Gmail account is ready to use: naming it in a trigger adds its source", async () => {
    const f = await gmailFixture();
    const ready = async () =>
      (await f.json(await f.app.request(`${f.sources}/ready`, { headers: f.owner.headers })))
        .sources as Array<{ key: string; kind: string; name: string }>;
    // Nothing to read until the person connects Gmail.
    expect((await ready()).map((source) => source.kind)).toEqual(["workspace"]);

    const connection = await f.connect(f.owner.subjectId);
    const key = `gmail:${connection.id}`;
    expect(await ready()).toEqual([
      { key, kind: "gmail", name: `Gmail (${MAILBOX})` },
      { key: "workspace", kind: "workspace", name: "This workspace" },
    ]);

    // Someone else in the workspace can't use another person's mailbox.
    const borrowed = await f.createAutomation(f.other.headers, {
      triggers: [{ sourceId: key, eventTypes: ["message.received"] }],
    });
    expect(borrowed.status).toBe(422);

    const automation = await f.automation(key);
    const sourceId = automation.events.triggers[0].sourceId as string;
    expect(sourceId).not.toBe(key);
    const source = await f.json(
      await f.app.request(`${f.sources}/${sourceId}`, { headers: f.owner.headers }),
    );
    // Named as it was offered.
    expect(source).toMatchObject({ kind: "gmail", name: `Gmail (${MAILBOX})` });
    // Once added it is an ordinary source, and a second use reuses it.
    expect((await ready()).map((entry) => entry.key)).toEqual(["workspace"]);
    const again = await f.automation(key);
    expect(again.events.triggers[0].sourceId).toBe(sourceId);
  });

  test("a mailbox connected twice is one account: offered once, added without choosing", async () => {
    const f = await gmailFixture();
    const ready = async () =>
      (await f.json(await f.app.request(`${f.sources}/ready`, { headers: f.owner.headers })))
        .sources as Array<{ key: string; kind: string; name: string }>;
    const first = await f.connect(f.owner.subjectId);
    const second = await f.connect(f.owner.subjectId, MAILBOX.toUpperCase());
    const offered = (await ready()).filter((entry) => entry.kind === "gmail");
    expect(offered).toHaveLength(1);
    expect(offered[0]!.name.toLowerCase()).toBe(`gmail (${MAILBOX})`);
    expect([`gmail:${first.id}`, `gmail:${second.id}`]).toContain(offered[0]!.key);

    const created = await f.createSource();
    expect(created.status).toBe(201);
    const { source } = await f.json(created);
    expect(source).toMatchObject({ kind: "gmail", name: `Gmail (${MAILBOX})` });
    const [{ connection_id: used }] = await shared.admin`select connection_id from event_sources
      where id = ${source.id}`;

    // Received through either connection, the mailbox is no longer offered.
    expect((await ready()).map((entry) => entry.kind)).toEqual(["workspace"]);
    const viaOther = await f.automation(`gmail:${used === first.id ? second.id : first.id}`);
    expect(viaOther.events.triggers[0].sourceId).toBe(source.id);

    // A different mailbox is its own account, and then a source needs a choice.
    const other = await f.connect(f.owner.subjectId, "second@example.com");
    expect(await ready()).toEqual([
      { key: `gmail:${other.id}`, kind: "gmail", name: "Gmail (second@example.com)" },
      { key: "workspace", kind: "workspace", name: "This workspace" },
    ]);
    const ambiguous = await f.createSource();
    expect(ambiguous.status).toBe(422);
    expect(await ambiguous.text()).toContain("more than one Gmail account");
  });

  test("new inbox mail wakes the automation once; Opengeni's own mail and earlier mail don't", async () => {
    const f = await gmailFixture();
    await f.connect(f.owner.subjectId);
    const { source } = await f.json(await f.createSource());
    f.gmail.receive("Early <early@customer.example>", "Sent before anyone listened");
    const automation = await f.automation(source.id);

    // The first read only learns where "now" is.
    await f.pump();
    expect(await f.feed()).toMatchObject({ cursor: "101", gap_pending: false });
    expect(await f.events(source.id)).toHaveLength(0);

    f.gmail.receive("Ada Lovelace <Ada@Customer.example>", "Order 42 is late");
    f.gmail.receive("Bob <bob@other.example>", "Lunch?");
    f.gmail.receive("Spam <spam@customer.example>", "Win", { labels: ["SPAM"] });
    await f.pump();
    const stored = await f.events(source.id);
    expect(stored.map((event) => event.subject)).toEqual(["Lunch?", "Order 42 is late"]);
    expect(stored[1]).toMatchObject({
      type: "message.received",
      summary: "Email from Ada Lovelace: Order 42 is late",
      url: `https://mail.google.com/mail/?authuser=${encodeURIComponent(MAILBOX)}#all/thread-msg-102`,
      actor: { kind: "person", name: "Ada Lovelace" },
      data: {
        mailbox: MAILBOX,
        from_address: "ada@customer.example",
        subject: "Order 42 is late",
        snippet: "About Order 42 is late",
        labels: ["INBOX", "UNREAD"],
      },
    });
    expect(await f.queued(automation.id)).toBe(1);
    await f.dispatch();
    expect(f.started.map((run) => run.taskId)).toEqual([automation.id]);

    // Reading again finds nothing new.
    await f.pump();
    expect(await f.events(source.id)).toHaveLength(2);

    // Mail Opengeni's own Gmail tools wrote is recorded but fires nothing.
    f.gmail.receive("Ada Lovelace <ada@customer.example>", "Your summary", {
      messageId: `<${crypto.randomUUID()}@opengeni.invalid>`,
    });
    // A message deleted before it is read is left out and said so.
    f.gmail.receive("Cy <cy@customer.example>", "Never mind", { deleted: true });
    await f.pump();
    const [own] = await f.events(source.id);
    expect(own).toMatchObject({ subject: "Your summary", actor: { kind: "opengeni" } });
    expect(await f.queued(automation.id)).toBe(1);
    const deliveries = (
      await f.json(
        await f.app.request(`${f.sources}/${source.id}/deliveries`, { headers: f.owner.headers }),
      )
    ).deliveries as Array<Record<string, any>>;
    expect(deliveries[0]?.reason).toBe("1 message was deleted before Opengeni read it");

    // History Gmail no longer keeps is a gap: reading starts from now.
    f.gmail.receive("Lost <lost@customer.example>", "Lost");
    f.gmail.expireHistory();
    await f.pump();
    expect(await f.feed()).toMatchObject({ gap_pending: true });
    f.gmail.receive("Dee <dee@customer.example>", "After the gap");
    await f.pump();
    const [latest] = await f.events(source.id);
    expect(latest).toMatchObject({ subject: "After the gap", gapBefore: true });
    expect(await f.feed()).toMatchObject({ gap_pending: false });

    // A replayed read fires its mail again.
    const [read] = (
      await f.json(
        await f.app.request(`${f.sources}/${source.id}/deliveries`, { headers: f.owner.headers }),
      )
    ).deliveries as Array<Record<string, any>>;
    const replay = await f.app.request(`${f.sources}/${source.id}/deliveries/${read!.id}/replay`, {
      method: "POST",
      headers: f.owner.headers,
    });
    expect(replay.status).toBe(201);
    expect((await f.json(replay)).delivery.eventIds).toHaveLength(1);
  });

  test("a person's mailbox is no longer read once they left the workspace, even with their automation on", async () => {
    const f = await gmailFixture();
    await f.connect(f.owner.subjectId);
    const { source } = await f.json(await f.createSource());
    const automation = await f.automation(source.id);
    await f.pump();
    f.gmail.receive("Ada <ada@customer.example>", "While they were here");
    await f.pump();
    expect(await f.events(source.id)).toHaveLength(1);

    const removed = await f.app.request(
      `/v1/workspaces/${f.workspace.id}/members/${encodeURIComponent(f.owner.subjectId)}`,
      { method: "DELETE", headers: f.service },
    );
    expect(removed.status, await removed.clone().text()).toBeLessThan(300);
    // Leaving paused it; an admin turns it on again.
    await shared.admin`update workspace_memberships
      set permissions = permissions || '["workspace:admin"]'::jsonb
      where workspace_id = ${f.workspace.id} and subject_id = ${f.other.subjectId}`;
    const resumed = await f.app.request(`${f.tasks}/${automation.id}/resume`, {
      method: "POST",
      headers: f.other.headers,
    });
    expect(resumed.status, await resumed.clone().text()).toBe(200);

    f.gmail.receive("Ada <ada@customer.example>", "After they left");
    const reads = f.gmail.requests.length;
    await f.pump();
    expect(f.gmail.requests.slice(reads)).toEqual([]);
    const triggers = await shared.admin`
      select status from event_triggers where task_id = ${automation.id}`;
    expect([...triggers]).toEqual([{ status: "blocked" }]);
  });

  test("a revoked sign-in blocks the triggers until it clears; pausing stops reading", async () => {
    const f = await gmailFixture();
    await f.connect(f.owner.subjectId);
    const { source } = await f.json(await f.createSource());
    const automation = await f.automation(source.id);
    await f.pump();

    f.gmail.revoke(true);
    await f.pump();
    const blocked = await f.task(automation.id);
    expect(blocked.events.triggers[0]).toMatchObject({
      status: "blocked",
      statusReason: "Reconnect Gmail to keep its mail coming",
      statusReasonCode: "reconnect",
    });
    // The source reads as blocked too: nothing listening on it receives mail.
    const sourceNow = async () =>
      await f.json(await f.app.request(`${f.sources}/${source.id}`, { headers: f.owner.headers }));
    // Marked as rolled up, so pickers still offer it: the fix is reconnecting, not a new source.
    expect(await sourceNow()).toMatchObject({
      status: "blocked",
      statusReasonCode: "reconnect",
      triggersBlocked: true,
    });
    const listed = (
      await f.json(await f.app.request(f.sources, { headers: f.owner.headers }))
    ).sources.find((entry: { id: string }) => entry.id === source.id);
    expect(listed).toMatchObject({ status: "blocked", statusReasonCode: "reconnect" });
    // Changing the source while it is blocked answers with the rolled-up status too.
    const renamed = await f.app.request(`${f.sources}/${source.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ name: "Support inbox" }),
    });
    expect(renamed.status).toBe(200);
    expect(await f.json(renamed)).toMatchObject({
      name: "Support inbox",
      status: "blocked",
      triggersBlocked: true,
    });
    // A run-once automation that has run no longer listens, so it blocks nothing.
    await shared.admin`update scheduled_task_event_settings set once = true, completed_at = now()
      where task_id = ${automation.id}`;
    expect(await sourceNow()).toMatchObject({ status: "active" });
    expect(await sourceNow()).not.toHaveProperty("triggersBlocked");
    await shared.admin`update scheduled_task_event_settings set once = false, completed_at = null
      where task_id = ${automation.id}`;
    // A block a person fixes is checked again every 15 minutes, however long it lasts.
    const waitMinutes = async () =>
      Number(
        (
          await shared.admin`select extract(epoch from next_action_at - now()) / 60 as minutes
            from event_source_feeds where workspace_id = ${f.workspace.id}`
        )[0]!.minutes,
      );
    expect(await waitMinutes()).toBeGreaterThan(14);
    await shared.admin`update event_source_feeds set failing_since = now() - interval '2 hours'
      where workspace_id = ${f.workspace.id}`;
    await f.pump();
    expect(await waitMinutes()).toBeGreaterThan(14);
    expect(await waitMinutes()).toBeLessThan(16);

    f.gmail.revoke(false);
    await f.pump();
    expect((await f.task(automation.id)).events.triggers[0]).toMatchObject({
      status: "active",
      statusReason: null,
      statusReasonCode: null,
    });
    expect(await sourceNow()).toMatchObject({ status: "active", statusReason: null });
    expect(await sourceNow()).not.toHaveProperty("triggersBlocked");

    const paused = await f.app.request(`${f.tasks}/${automation.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ status: "paused" }),
    });
    expect(paused.status).toBe(200);
    await f.pump();
    expect(await f.feed()).toMatchObject({ cursor: null });
    const reads = f.gmail.requests.length;
    await f.pump();
    expect(f.gmail.requests.length).toBe(reads);
  });

  test("empty history pages after the last record don't hold a mailbox back", async () => {
    const f = await gmailFixture();
    await f.connect(f.owner.subjectId);
    const { source } = await f.json(await f.createSource());
    await f.automation(source.id);
    await f.pump();

    f.gmail.followWithEmptyPages(20);
    const message = f.gmail.receive("Ada <ada@customer.example>", "Order 42 is late");
    await f.pump();
    expect(await f.feed()).toMatchObject({ cursor: String(message.historyId) });
    expect(await f.events(source.id)).toHaveLength(1);
  });

  test("a Gmail account connected through Nango is a source like any other, read through the Nango proxy", async () => {
    await switchBackend("gmail", "nango");
    await switchBackend("google-calendar", "nango");
    try {
      const f = await gmailFixture({ nango: true });
      const ready = async (headers = f.owner.headers) =>
        (await f.json(await f.app.request(`${f.sources}/ready`, { headers }))).sources as Array<{
          key: string;
          kind: string;
          name: string;
        }>;
      // The person's native Gmail is not usable while Gmail is served through
      // Nango, exactly as in their chats.
      await f.connect(f.owner.subjectId, "native@example.com");
      expect((await ready()).map((source) => source.kind)).toEqual(["workspace"]);
      const nativeOnly = await f.createSource();
      expect(nativeOnly.status).toBe(422);
      expect(await nativeOnly.text()).toContain("Connect your Gmail account first");

      const connection = await f.connectNango(f.owner.subjectId);
      // Calendar through Nango has no MCP endpoint to listen to: it is neither
      // offered nor contacted.
      await f.connectNango(f.owner.subjectId, MAILBOX, "nango-calendar", "google-calendar");
      const key = `gmail:${connection.id}`;
      expect(await ready()).toEqual([
        { key, kind: "gmail", name: `Gmail (${MAILBOX})` },
        { key: "workspace", kind: "workspace", name: "This workspace" },
      ]);
      expect(f.gmail.elsewhere).toEqual([]);
      const calendar = await f.app.request(f.sources, {
        method: "POST",
        headers: f.owner.headers,
        body: JSON.stringify({ kind: "mcp", serverId: "google-calendar" }),
      });
      expect(calendar.status).toBe(422);
      expect(await calendar.text()).toContain("Google Calendar doesn't offer events");
      expect(f.gmail.elsewhere).toEqual([]);

      // The account stays its owner's: nobody else in the workspace can use it.
      expect((await ready(f.other.headers)).map((source) => source.kind)).toEqual(["workspace"]);
      const borrowed = await f.createAutomation(f.other.headers, {
        triggers: [{ sourceId: key, eventTypes: ["message.received"] }],
      });
      expect(borrowed.status).toBe(422);

      const created = await f.createSource();
      expect(created.status).toBe(201);
      const { source } = await f.json(created);
      expect(source).toMatchObject({
        kind: "gmail",
        name: `Gmail (${MAILBOX})`,
        ownerSubjectId: f.owner.subjectId,
      });
      const [{ connection_id: used }] = await shared.admin`select connection_id from event_sources
        where id = ${source.id}`;
      expect(used).toBe(connection.id);

      const automation = await f.automation(source.id);
      await f.pump();
      f.gmail.receive("Ada Lovelace <ada@customer.example>", "Order 42 is late");
      await f.pump();
      await f.dispatch();
      expect(await f.queued(automation.id)).toBe(1);
      expect((await f.events(source.id))[0]).toMatchObject({ subject: "Order 42 is late" });
      // Every read went through Nango; Gmail was never called directly.
      expect(f.gmail.requests.length).toBeGreaterThan(0);
      expect(f.gmail.proxied).toEqual(f.gmail.requests);
      // Proxied reads are counted like the Gmail tools' requests.
      await waitFor(
        async () =>
          Number(
            (
              await shared.admin`select count(*)::int as count from nango_usage_events
                where workspace_id = ${f.workspace.id} and kind = 'proxy_request'
                  and connection_id = ${connection.id} and subject_id = ${f.owner.subjectId}`
            )[0]!.count,
          ) >= f.gmail.proxied.length,
        { timeoutMs: 10_000 },
      );
    } finally {
      await switchBackend("gmail", "native");
      await switchBackend("google-calendar", "native");
    }
  });

  test("a Gmail source keeps its mailbox when Gmail moves to Nango and back, never another person's account", async () => {
    try {
      await switchBackend("gmail", "native");
      const f = await gmailFixture({ nango: true });
      await f.connect(f.owner.subjectId);
      const { source } = await f.json(await f.createSource());
      const automation = await f.automation(source.id);
      await f.pump();
      const trigger = async () => (await f.task(automation.id)).events.triggers[0];
      expect(await trigger()).toMatchObject({ status: "active" });

      // Served through Nango, the source keeps reading with its own sign-in,
      // exactly as before the move, so nothing that worked stops.
      await switchBackend("gmail", "nango");
      f.gmail.receive("Ada Lovelace <ada@customer.example>", "Still native");
      await f.pump();
      expect((await f.events(source.id))[0]).toMatchObject({ subject: "Still native" });
      expect(await trigger()).toMatchObject({ status: "active" });
      expect(f.gmail.proxied).toEqual([]);

      // Another person's connection of the same mailbox is never used, nor
      // the owner's connection of another mailbox.
      await f.connectNango(f.other.subjectId, MAILBOX, NANGO_CONNECTION);
      await f.connectNango(f.owner.subjectId, "elsewhere@example.com", "nango-elsewhere");
      await f.pump();
      expect(f.gmail.proxied).toEqual([]);
      expect(await trigger()).toMatchObject({ status: "active" });

      // The owner connecting the same mailbox through Nango, as their chats
      // now use it (here twice, so the two read alike but for when they were
      // connected), moves the source to it. Its account is checked first: a
      // sign-in that turns out to be another mailbox reads no mail.
      await f.connectNango(f.owner.subjectId);
      await f.connectNango(f.owner.subjectId, MAILBOX, NANGO_CONNECTION_AGAIN);
      f.gmail.nangoSignsInAs("someone-else@example.com");
      const before = f.gmail.requests.length;
      await f.pump();
      expect(f.gmail.requests.slice(before)).toEqual(["/profile"]);
      expect(await trigger()).toMatchObject({
        status: "blocked",
        statusReasonCode: "account_changed",
      });
      // A mismatch isn't remembered: the next read checks again. Once it is
      // the mailbox, it reads, and the check isn't repeated every read.
      f.gmail.nangoSignsInAs(null);
      const profiles = () => f.gmail.requests.filter((path) => path === "/profile").length;
      const unchecked = profiles();
      await f.pump();
      const checked = profiles();
      expect(checked).toBe(unchecked + 1);
      await f.pump();
      expect(profiles()).toBe(checked);
      expect(await trigger()).toMatchObject({ status: "active", statusReason: null });
      f.gmail.receive("Ada Lovelace <ada@customer.example>", "Through Nango");
      await f.pump();
      expect((await f.events(source.id))[0]).toMatchObject({ subject: "Through Nango" });
      expect(f.gmail.proxied.length).toBeGreaterThan(0);
      expect(f.gmail.requests.slice(before)).toEqual(f.gmail.proxied);

      // Back on the native backend, its own connection reads it again directly.
      await switchBackend("gmail", "native");
      const proxiedBefore = f.gmail.proxied.length;
      f.gmail.receive("Bob <bob@customer.example>", "Native again");
      await f.pump();
      expect((await f.events(source.id))[0]).toMatchObject({ subject: "Native again" });
      expect(f.gmail.proxied.length).toBe(proxiedBefore);

      // Once the source's own sign-in is gone and the owner has no
      // connection of the mailbox their chats use, it asks to reconnect and
      // still never borrows another person's account.
      await switchBackend("gmail", "nango");
      await shared.admin`update connections set status = 'revoked'
        where workspace_id = ${f.workspace.id}
          and created_by_subject_id = ${f.owner.subjectId}
          and (provider_domain = 'gmailmcp.googleapis.com' or metadata->>'gmailEmail' = ${MAILBOX})`;
      const stopped = f.gmail.requests.length;
      await f.pump();
      expect(f.gmail.requests.length).toBe(stopped);
      expect(await trigger()).toMatchObject({
        status: "blocked",
        statusReason: "Reconnect Gmail to keep its mail coming",
        statusReasonCode: "reconnect",
      });
    } finally {
      await switchBackend("gmail", "native");
    }
  });
});

describe("This workspace event sources", () => {
  const transcription = { providerId: "elevenlabs", model: "scribe_v2", options: {} };

  async function workspaceFixture() {
    const f = await fixture({ enabled: true });
    const started: EventOccurrenceToStart[] = [];
    const createSource = async (headers: Record<string, string>) =>
      await f.app.request(f.sources, {
        method: "POST",
        headers,
        body: JSON.stringify({ kind: "workspace" }),
      });
    const pump = async () => {
      await shared.admin`update event_source_feeds
        set next_action_at = now() - interval '1 second', lease_until = null
        where workspace_id = ${f.workspace.id}`;
      await pumpDueEventSourceFeeds({ db: db.db, settings: f.settings, bus: f.bus });
    };
    const dispatch = async () => {
      await makeDue(f.workspace.id);
      await dispatchDueEventTriggers({
        db: db.db,
        settings: f.settings,
        bus: f.bus,
        startRun: async (occurrence) => {
          if (occurrence.workspaceId === f.workspace.id) started.push(occurrence);
        },
      });
    };
    const queued = async (taskId: string) =>
      Number(
        (
          await shared.admin`select count(*)::int as count from scheduled_task_event_inbox
            where task_id = ${taskId}`
        )[0]!.count,
      );
    const events = async (sourceId: string, headers: Record<string, string>) =>
      (await f.json(await f.app.request(`${f.sources}/${sourceId}/events`, { headers })))
        .events as Array<Record<string, any>>;
    /** A meeting by `subjectId` whose first transcript is now ready. */
    const meeting = async (
      subjectId: string,
      title: string,
      visibility: "private" | "workspace",
    ): Promise<string> => {
      const actor = { workspaceId: f.workspace.id, subjectId };
      const recordingId = crypto.randomUUID();
      await createRecording(db.db, {
        ...actor,
        accountId: f.workspace.accountId,
        recordingId,
        title,
        visibility,
        tracks: [{ trackNumber: 0, source: "microphone", mimeType: "audio/webm" }],
      });
      await reserveRecordingChunks(db.db, {
        ...actor,
        recordingId,
        trackNumber: 0,
        chunks: [
          {
            chunkNumber: 0,
            byteLength: 100,
            sha256: createHash("sha256").update(recordingId).digest("hex"),
            startMilliseconds: 0,
            durationMilliseconds: 5_000,
          },
        ],
      });
      await markRecordingChunksUploaded(db.db, {
        ...actor,
        recordingId,
        trackNumber: 0,
        chunkNumbers: [0],
      });
      const versionId = crypto.randomUUID();
      await finalizeRecording(db.db, {
        ...actor,
        recordingId,
        tracks: [{ trackNumber: 0, chunkCount: 1 }],
        transcription,
        versionId,
      });
      const processingOwner = crypto.randomUUID();
      await claimRecordingTranscriptVersion(db.db, {
        ...actor,
        versionId,
        processingOwner,
        leaseSeconds: 600,
      });
      await completeRecordingTranscriptVersion(db.db, {
        ...actor,
        versionId,
        processingOwner,
        languages: ["en"],
        diarized: false,
        diarization: "none",
        audioMilliseconds: 5_000,
        segments: [
          {
            startMilliseconds: 0,
            endMilliseconds: 4_000,
            trackNumber: 0,
            speakerLabel: "speaker_0",
            text: "We agreed to ship on Friday.",
          },
        ],
      });
      return recordingId;
    };
    return { ...f, started, createSource, pump, dispatch, queued, events, meeting };
  }

  test("it is each person's own, and a workspace key can't make one", async () => {
    const f = await workspaceFixture();
    const first = await f.createSource(f.owner.headers);
    expect(first.status).toBe(201);
    const { source } = await f.json(first);
    expect(source).toMatchObject({
      kind: "workspace",
      name: "This workspace",
      ownerSubjectId: f.owner.subjectId,
      visibility: "private",
      webhookUrl: null,
    });
    // Asking again returns the same source, so clients add it on first use.
    expect((await f.json(await f.createSource(f.owner.headers))).source.id).toBe(source.id);
    // Everyone else gets their own, and can't see this one.
    const theirs = (await f.json(await f.createSource(f.other.headers))).source;
    expect(theirs.id).not.toBe(source.id);
    expect(
      (await f.app.request(`${f.sources}/${source.id}`, { headers: f.other.headers })).status,
    ).toBe(404);
    expect((await f.createSource(f.service)).status).toBe(422);
    const widened = await f.app.request(`${f.sources}/${source.id}`, {
      method: "PATCH",
      headers: f.owner.headers,
      body: JSON.stringify({ visibility: "workspace" }),
    });
    expect(widened.status).toBe(422);
    const types = await f.json(
      await f.app.request(`${f.sources}/${source.id}/event-types`, { headers: f.owner.headers }),
    );
    expect(types.eventTypes.map((entry: { type: string }) => entry.type)).toContain(
      "recording.transcript.ready",
    );
  });

  test("an automation whose trigger could never fire is refused, saying why", async () => {
    const f = await workspaceFixture();
    const { source } = await f.json(await f.createSource(f.owner.headers));
    const refusal = async (trigger: Record<string, unknown>) => {
      const response = await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId: source.id, ...trigger }],
      });
      return { status: response.status, text: await response.text() };
    };
    const ready = ["recording.transcript.ready"];
    // The text "true" never equals the true the event carries.
    const quoted = await refusal({
      eventTypes: ready,
      conditions: [
        { field: "data.purpose", op: "equals", value: "meeting" },
        { field: "data.recordedByYou", op: "equals", value: "true" },
      ],
    });
    expect(quoted.status).toBe(422);
    expect(quoted.text).toContain(
      'Trigger 1, condition 2: data.recordedByYou is true or false, so \\"true\\" never matches it.',
    );
    const missing = await refusal({
      eventTypes: ready,
      conditions: [{ field: "data.transcriptText", op: "contains", value: "budget" }],
    });
    expect(missing.status).toBe(422);
    expect(missing.text).toContain(
      'Trigger 1, condition 1: data.transcriptText is not a field of \\"recording.transcript.ready\\" events.',
    );
    const unknownType = await refusal({ eventTypes: ["recording.transcript_ready"] });
    expect(unknownType.status).toBe(422);
    expect(unknownType.text).toContain("doesn't offer");
    expect(
      (
        await refusal({
          eventTypes: ready,
          conditions: [{ field: "data.recordedByYou", op: "equals", value: true }],
        })
      ).status,
    ).toBe(201);
  });

  test("a meeting's transcript becoming ready wakes its owner's automation, never someone else's", async () => {
    const f = await workspaceFixture();
    const { source } = await f.json(await f.createSource(f.owner.headers));
    const created = await f.createAutomation(f.owner.headers, {
      triggers: [
        {
          sourceId: source.id,
          eventTypes: ["recording.transcript.ready"],
          conditions: [{ field: "data.purpose", op: "equals", value: "meeting" }],
        },
      ],
    });
    expect(created.status).toBe(201);
    const automation = await f.json(created);
    // What the Meeting notes template listens for: only meetings its owner recorded.
    const ownMeetings = await f.json(
      await f.createAutomation(f.owner.headers, {
        triggers: [
          {
            sourceId: source.id,
            eventTypes: ["recording.transcript.ready"],
            conditions: [
              { field: "data.purpose", op: "equals", value: "meeting" },
              { field: "data.recordedByYou", op: "equals", value: true },
            ],
          },
        ],
      }),
    );
    const earlier = await f.meeting(f.owner.subjectId, "Before anyone listened", "private");

    // The first read only learns where "now" is.
    await f.pump();
    expect(await f.events(source.id, f.owner.headers)).toHaveLength(0);

    const mine = await f.meeting(f.owner.subjectId, "Weekly sync", "private");
    await f.meeting(f.other.subjectId, "Their private 1:1", "private");
    const sharedMeeting = await f.meeting(f.other.subjectId, "All hands", "workspace");
    await f.pump();

    const stored = await f.events(source.id, f.owner.headers);
    const ready = stored.filter((event) => event.type === "recording.transcript.ready");
    expect(ready.map((event) => event.subject).sort()).toEqual(["All hands", "Weekly sync"]);
    expect(stored.some((event) => event.subject === "Their private 1:1")).toBe(false);
    expect(stored.some((event) => event.data.recordingId === earlier)).toBe(false);
    expect(ready.find((event) => event.data.recordingId === mine)).toMatchObject({
      summary: "Meeting transcript ready: Weekly sync",
      actor: { kind: "unknown" },
      data: {
        recordingId: mine,
        title: "Weekly sync",
        purpose: "meeting",
        visibility: "private",
        recordedByYou: true,
      },
    });
    expect(ready.find((event) => event.data.recordingId === sharedMeeting)?.data).toMatchObject({
      ownerSubjectId: f.other.subjectId,
      recordedByYou: false,
    });
    expect(await f.queued(automation.id)).toBe(2);
    expect(await f.queued(ownMeetings.id)).toBe(1);
    await f.dispatch();
    expect(f.started.map((run) => run.taskId).sort()).toEqual(
      [automation.id, ownMeetings.id].sort(),
    );

    // Reading again finds nothing new, even though it looks back.
    await f.pump();
    expect(await f.events(source.id, f.owner.headers)).toHaveLength(stored.length);

    // The other person's source sees their own private meeting once they listen.
    const theirs = (await f.json(await f.createSource(f.other.headers))).source;
    expect(
      (
        await f.createAutomation(f.other.headers, {
          triggers: [{ sourceId: theirs.id, eventTypes: ["recording.transcript.ready"] }],
        })
      ).status,
    ).toBe(201);
    await f.pump();
    await f.meeting(f.other.subjectId, "Another 1:1", "private");
    await f.pump();
    expect((await f.events(theirs.id, f.other.headers)).map((event) => event.subject)).toContain(
      "Another 1:1",
    );
    expect(
      (await f.events(source.id, f.owner.headers)).some((event) => event.subject === "Another 1:1"),
    ).toBe(false);

    // A replayed read fires its events again.
    const [read] = (
      await f.json(
        await f.app.request(`${f.sources}/${source.id}/deliveries`, { headers: f.owner.headers }),
      )
    ).deliveries as Array<Record<string, any>>;
    const replay = await f.app.request(`${f.sources}/${source.id}/deliveries/${read!.id}/replay`, {
      method: "POST",
      headers: f.owner.headers,
    });
    expect(replay.status).toBe(201);
    expect((await f.json(replay)).delivery.eventIds.length).toBeGreaterThan(0);
  });

  test("notes an agent saves are Opengeni's own, so they don't wake an automation by default", async () => {
    const f = await workspaceFixture();
    const { source } = await f.json(await f.createSource(f.owner.headers));
    const created = await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: source.id, eventTypes: ["recording.notes.updated"] }],
    });
    expect(created.status).toBe(201);
    const automation = await f.json(created);
    const recordingId = await f.meeting(f.owner.subjectId, "Planning", "private");
    await f.pump();

    const actor = { workspaceId: f.workspace.id, subjectId: f.owner.subjectId };
    const agentChat = crypto.randomUUID();
    await saveRecordingNote(db.db, {
      ...actor,
      recordingId,
      kind: "notes",
      body: "## Summary\nShip on Friday.",
      sessionId: agentChat,
    });
    await saveRecordingNote(db.db, {
      ...actor,
      recordingId,
      kind: "notes",
      body: "## Summary\nShip on Friday, after the review.",
    });
    await f.pump();

    const saved = (await f.events(source.id, f.owner.headers)).filter(
      (event) => event.type === "recording.notes.updated",
    );
    expect(saved).toHaveLength(2);
    expect(saved.find((event) => event.data.sessionId === agentChat)).toMatchObject({
      summary: "Meeting notes saved: Planning",
      actor: { kind: "opengeni" },
      data: { recordingId, noteRevision: 1 },
    });
    expect(saved.find((event) => event.data.noteRevision === 2)).toMatchObject({
      actor: { kind: "unknown" },
      data: { sessionId: null },
    });
    // Only the person's save wakes it; the agent's needs "Also run for what Opengeni does".
    expect(await f.queued(automation.id)).toBe(1);
    const types = await f.json(
      await f.app.request(`${f.sources}/${source.id}/event-types`, { headers: f.owner.headers }),
    );
    expect(
      types.eventTypes.find((entry: { type: string }) => entry.type === "recording.notes.updated")
        ?.fields,
    ).toContainEqual({
      field: "data.sessionId",
      description: "The chat whose agent saved them; null when a person did",
    });
  });

  /** A chat `person` starts through the API, and its first turn. */
  async function chat(
    f: Awaited<ReturnType<typeof workspaceFixture>>,
    person: { headers: Record<string, string> },
    title: string,
    visibility: "private" | "workspace",
  ) {
    const response = await f.app.request(`/v1/workspaces/${f.workspace.id}/sessions`, {
      method: "POST",
      headers: person.headers,
      body: JSON.stringify({ initialMessage: title, resources: [], tools: [], visibility }),
    });
    expect(response.status).toBe(202);
    const sessionId = String((await f.json(response)).id);
    const [turn] = await shared.admin<{ id: string }[]>`
      select id from session_turns where session_id = ${sessionId} order by created_at limit 1`;
    return { sessionId, turnId: turn!.id };
  }

  async function finish(
    f: Awaited<ReturnType<typeof workspaceFixture>>,
    target: { sessionId: string; turnId: string },
    output: string,
  ) {
    await appendSessionEvents(db.db, f.workspace.id, target.sessionId, [
      { type: "turn.completed", turnId: target.turnId, payload: { output } },
    ]);
  }

  test("another chat finishing wakes an automation; another person's private chat never does", async () => {
    const f = await workspaceFixture();
    const { source } = await f.json(await f.createSource(f.owner.headers));
    const automation = await f.json(
      await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId: source.id, eventTypes: ["turn.completed"] }],
      }),
    );
    const types = await f.json(
      await f.app.request(`${f.sources}/${source.id}/event-types`, { headers: f.owner.headers }),
    );
    const offered = types.eventTypes.map((entry: { type: string }) => entry.type);
    expect(offered).toEqual(expect.arrayContaining(["turn.completed", "usage.exhausted"]));
    expect(offered).not.toContain("session.status.changed");
    // The first read only learns where "now" is.
    await f.pump();

    const research = await chat(f, f.owner, "Research", "private");
    const theirs = await chat(f, f.other, "Their private chat", "private");
    const team = await chat(f, f.other, "Team plan", "workspace");
    await finish(f, research, "Found three sources.");
    await finish(f, theirs, "Private answer");
    await finish(f, team, "Plan ready");
    await f.pump();

    const stored = (await f.events(source.id, f.owner.headers)).filter(
      (event) => event.type === "turn.completed",
    );
    expect(stored.map((event) => event.data.sessionId).sort()).toEqual(
      [research.sessionId, team.sessionId].sort(),
    );
    expect(stored.find((event) => event.data.sessionId === research.sessionId)).toMatchObject({
      subject: "New conversation",
      summary: "Chat finished: New conversation",
      url: `https://opengeni.example/workspaces/${f.workspace.id}/sessions/${research.sessionId}`,
      actor: { kind: "person" },
      data: {
        sessionId: research.sessionId,
        turnId: research.turnId,
        startedByYou: true,
        answerExcerpt: "Found three sources.",
      },
    });
    expect(stored.find((event) => event.data.sessionId === team.sessionId)?.data.startedByYou).toBe(
      false,
    );
    expect(stored.some((event) => event.data.sessionId === theirs.sessionId)).toBe(false);
    expect(await f.queued(automation.id)).toBe(2);
    await f.dispatch();
    expect(f.started.map((run) => run.taskId)).toEqual([automation.id]);
  });

  test("a chain of automations stops past three levels, with one skipped run on record", async () => {
    const f = await workspaceFixture();
    const { source } = await f.json(await f.createSource(f.owner.headers));
    const automation = await f.json(
      await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId: source.id, eventTypes: ["turn.completed"], includeOwnEvents: true }],
      }),
    );
    await f.pump();
    const report = await chat(f, f.owner, "Nightly report", "private");
    /** The fact a chat of an automation run at `depth` writes when it finishes. */
    const finishedAtDepth = async (depth: number) => {
      const id = crypto.randomUUID();
      await shared.admin`insert into workspace_activity_events (workspace_id, id, account_id, type,
          occurred_at, session_id, turn_id, subject_id, automation_id, automation_run_id,
          chain_depth, data)
        values (${f.workspace.id}, ${id}, ${f.workspace.accountId}, 'turn.completed', now(),
          ${report.sessionId}, ${report.turnId}, ${f.owner.subjectId}, ${automation.id},
          ${crypto.randomUUID()}, ${depth}, '{}'::jsonb)`;
      return id;
    };

    // A third-level run's chat finishing would start a fourth level: nothing starts.
    await finishedAtDepth(3);
    await f.pump();
    const [deep] = (await f.events(source.id, f.owner.headers)).filter(
      (event) => event.type === "turn.completed",
    );
    expect(deep).toMatchObject({ actor: { kind: "opengeni" } });
    const [depth] = await shared.admin<{ chain_depth: number }[]>`
      select chain_depth from inbound_events where id = ${deep!.id}`;
    expect(depth?.chain_depth).toBe(3);
    expect(await f.queued(automation.id)).toBe(1);
    await f.dispatch();
    expect(f.started).toEqual([]);
    const skipped = await shared.admin<{ status: string; error: string }[]>`
      select status, error from scheduled_task_runs where task_id = ${automation.id}`;
    expect([...skipped]).toEqual([{ status: "skipped", error: "chain_limit" }]);

    // A second-level run's chat finishing still starts the third level.
    await finishedAtDepth(2);
    await f.pump();
    await f.dispatch();
    expect(f.started.map((run) => run.taskId)).toEqual([automation.id]);
  });

  test("a written fact wakes the feed at once; the timer only catches missed wakes", async () => {
    const f = await workspaceFixture();
    const { source } = await f.json(await f.createSource(f.owner.headers));
    await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: source.id, eventTypes: ["recording.transcript.ready"] }],
    });
    await f.pump();
    const waitSeconds = async () =>
      Number(
        (
          await shared.admin`select extract(epoch from next_action_at - now()) as seconds
            from event_source_feeds where source_id = ${source.id}`
        )[0]!.seconds,
      );
    // Nobody hears the hints: the 15-second timer.
    expect(await waitSeconds()).toBeLessThan(16);

    const listening = createDb(shared.appUrl, { notificationDatabaseUrl: shared.appUrl });
    const wakes = startWorkspaceFactWakes({ db: listening.db, settings: f.settings, bus: f.bus });
    try {
      await until(wakes.heard);
      // The meeting's transcript commits, the hint wakes the feed, and it is read now.
      await f.meeting(f.owner.subjectId, "Weekly sync", "private");
      await until(async () =>
        (await f.events(source.id, f.owner.headers)).some(
          (event) => event.type === "recording.transcript.ready",
        ),
      );
      // Hints are heard, so the next read is a 5-minute safety check.
      await until(async () => (await waitSeconds()) > 60);
      expect(await waitSeconds()).toBeLessThan(301);
    } finally {
      await wakes.stop();
      await listening.close();
    }
  });

  test("a wake during a read keeps the feed due; a failing feed keeps its retry wait", async () => {
    const f = await workspaceFixture();
    const { source } = await f.json(await f.createSource(f.owner.headers));
    // Nothing listens yet: nothing to wake.
    expect(await wakeWorkspaceEventSourceFeeds(db.db, f.workspace.id)).toEqual([]);
    await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: source.id, eventTypes: ["turn.completed"] }],
    });
    await f.pump();
    const later = new Date(Date.now() + 60_000);
    const due = async () =>
      (
        await shared.admin<{ due: boolean }[]>`select next_action_at <= now() as due
          from event_source_feeds where source_id = ${source.id}`
      )[0]!.due;
    const read = async (wakeMidway: boolean) => {
      await shared.admin`update event_source_feeds set next_action_at = now() - interval '1 second'
        where source_id = ${source.id}`;
      const claimed = await claimEventSourceFeed(db.db, f.workspace.id, source.id, 60_000);
      expect(claimed).not.toBeNull();
      // Claimed: the next read is the lease's end, to the microsecond.
      const [leased] = await shared.admin<{ same: boolean }[]>`
        select next_action_at = lease_until as same from event_source_feeds
        where source_id = ${source.id}`;
      expect(leased?.same).toBe(true);
      if (wakeMidway) {
        expect(await wakeWorkspaceEventSourceFeeds(db.db, f.workspace.id)).toEqual([source.id]);
      }
      await finishEventSourceFeedStep(db.db, f.workspace.id, source.id, {
        claimGeneration: claimed!.feed.claimGeneration,
        nextActionAt: later,
        outcome: { kind: "success" },
      });
    };
    await read(false);
    expect(await due()).toBe(false);
    await read(true);
    expect(await due()).toBe(true);

    await shared.admin`update event_source_feeds set failures = 2, next_action_at = ${later}
      where source_id = ${source.id}`;
    expect(await wakeWorkspaceEventSourceFeeds(db.db, f.workspace.id)).toEqual([]);
    expect(await due()).toBe(false);
  });

  test("a fact whose transaction commits long after it was written is delivered, once", async () => {
    const f = await workspaceFixture();
    const { source } = await f.json(await f.createSource(f.owner.headers));
    const automation = await f.json(
      await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId: source.id, eventTypes: ["turn.completed"] }],
      }),
    );
    await f.pump();
    // The feed has listened for an hour.
    await shared.admin`update event_source_feeds
      set cursor = (cursor::jsonb || jsonb_build_object('from',
        ${new Date(Date.now() - 60 * 60_000).toISOString()}::text))::text
      where source_id = ${source.id}`;
    const team = await chat(f, f.other, "Team plan", "workspace");
    const slow = crypto.randomUUID();
    const stored = async (factId: string) =>
      Number(
        (
          await shared.admin`select count(*)::int as count from inbound_events
            where source_id = ${source.id} and external_id = ${factId}`
        )[0]!.count,
      );
    // A transaction writes its fact half an hour before it commits.
    let written!: () => void;
    const wrote = new Promise<void>((resolve) => (written = resolve));
    let commit!: () => void;
    const committing = new Promise<void>((resolve) => (commit = resolve));
    const writer = shared.admin.begin(async (sql) => {
      await sql`insert into workspace_activity_events (workspace_id, id, account_id, type,
          occurred_at, created_at, session_id, turn_id, subject_id, data)
        values (${f.workspace.id}, ${slow}, ${f.workspace.accountId}, 'turn.completed',
          now() - interval '30 minutes', now() - interval '30 minutes', ${team.sessionId},
          ${team.turnId}, ${f.other.subjectId}, '{}'::jsonb)`;
      written();
      await committing;
    });
    try {
      await wrote;
      // Meanwhile later facts commit and are read, more than once.
      await finish(f, team, "Plan ready");
      await f.pump();
      await f.pump();
      expect(await stored(slow)).toBe(0);
      expect(await f.queued(automation.id)).toBe(1);
    } finally {
      commit();
      await writer;
    }
    await f.pump();
    expect(await stored(slow)).toBe(1);
    await f.pump();
    expect(await stored(slow)).toBe(1);
    expect(await f.queued(automation.id)).toBe(2);
  });

  test("during a rolling deploy the previous release resumes the feed where it was, and back", async () => {
    const f = await workspaceFixture();
    const { source } = await f.json(await f.createSource(f.owner.headers));
    const automation = await f.json(
      await f.createAutomation(f.owner.headers, {
        triggers: [{ sourceId: source.id, eventTypes: ["turn.completed"] }],
      }),
    );
    await f.pump();
    const cursor = async () =>
      JSON.parse(
        (
          await shared.admin<{ cursor: string }[]>`select cursor from event_source_feeds
            where source_id = ${source.id}`
        )[0]!.cursor,
      ) as Record<string, unknown>;
    // The previous release reads a cursor as {from, read} and starts the feed
    // again from now when either is missing.
    const previousRelease = (value: Record<string, unknown>) => {
      const from = typeof value.from === "string" ? new Date(value.from) : null;
      const read = typeof value.read === "string" ? new Date(value.read) : null;
      return from && read && !Number.isNaN(from.getTime()) && !Number.isNaN(read.getTime())
        ? { from: from.toISOString(), read: read.toISOString() }
        : null;
    };
    const started = await cursor();
    expect(previousRelease(started)).toEqual({
      from: started.from as string,
      read: started.from as string,
    });

    const team = await chat(f, f.other, "Team plan", "workspace");
    await finish(f, team, "Plan ready");
    await f.pump();
    expect(await f.queued(automation.id)).toBe(1);
    const advanced = await cursor();
    const seen = previousRelease(advanced);
    // It keeps the feed's start, and moved its own position to this read.
    expect(seen?.from).toBe(started.from as string);
    expect(new Date(seen!.read).getTime()).toBeGreaterThan(
      new Date(started.from as string).getTime(),
    );

    // A replica of the previous release reads next and writes its own cursor;
    // a chat finishes after that, and this release picks the feed up again.
    await shared.admin`update event_source_feeds
      set cursor = ${JSON.stringify(seen)} where source_id = ${source.id}`;
    const later = await chat(f, f.other, "Next plan", "workspace");
    await finish(f, later, "Next plan ready");
    await f.pump();
    await f.pump();
    expect(await f.queued(automation.id)).toBe(2);
    expect(previousRelease(await cursor())?.from).toBe(started.from as string);
  });

  test("a read that lost its claim can't move the feed back", async () => {
    const f = await workspaceFixture();
    const { source } = await f.json(await f.createSource(f.owner.headers));
    await f.createAutomation(f.owner.headers, {
      triggers: [{ sourceId: source.id, eventTypes: ["turn.completed"] }],
    });
    await f.pump();
    const cursor = async () =>
      (
        await shared.admin<{ cursor: string }[]>`select cursor from event_source_feeds
          where source_id = ${source.id}`
      )[0]!.cursor;
    // One replica claims the feed and stalls past its lease.
    await shared.admin`update event_source_feeds set next_action_at = now() - interval '1 second'
      where source_id = ${source.id}`;
    const stalled = await claimEventSourceFeed(db.db, f.workspace.id, source.id, 60_000);
    expect(stalled).not.toBeNull();
    const staleCursor = stalled!.feed.cursor!;
    // Another replica takes the feed over and reads a chat that finished.
    const team = await chat(f, f.other, "Team plan", "workspace");
    await finish(f, team, "Plan ready");
    await f.pump();
    const advanced = await cursor();
    expect(advanced).not.toBe(staleCursor);

    // The stalled read wakes up and writes what it read: nothing changes.
    const body = new TextEncoder().encode("{}");
    const dedupeKey = `stale:${crypto.randomUUID()}`;
    await expect(
      recordEventSourceFeedDelivery(db.db, {
        workspaceId: f.workspace.id,
        sourceId: source.id,
        cursor: staleCursor,
        claim: { generation: stalled!.feed.claimGeneration, leaseMs: 60_000 },
        delivery: {
          status: "accepted",
          reason: null,
          dedupeKey,
          body,
          bodyBytes: body.byteLength,
          bodySha256: createHash("sha256").update(body).digest("hex"),
          headers: {},
          events: [],
          match: () => false,
        },
      }),
    ).rejects.toThrow("Another read took over this feed");
    expect(
      await finishEventSourceFeedStep(db.db, f.workspace.id, source.id, {
        claimGeneration: stalled!.feed.claimGeneration,
        cursor: staleCursor,
        nextActionAt: new Date(Date.now() + 60 * 60_000),
        outcome: { kind: "success" },
      }),
    ).toBeNull();
    expect(await cursor()).toBe(advanced);
    const [kept] = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from event_deliveries
      where source_id = ${source.id} and dedupe_key = ${dedupeKey}`;
    expect(kept!.count).toBe(0);
  });
});

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

describe("automation templates", () => {
  const sendJson = (headers: Record<string, string>, method: string, body?: unknown) => ({
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

  test("a saved template is the workspace's to use, and its saver's or an admin's to change", async () => {
    const f = await fixture({ enabled: true });
    const templates = `/v1/workspaces/${f.workspace.id}/automation-templates`;
    const teamSource = (
      await f.json(
        await f.app.request(
          f.sources,
          sendJson(f.owner.headers, "POST", {
            kind: "webhook",
            adapter: "standard",
            name: "Orders",
            visibility: "workspace",
          }),
        ),
      )
    ).source;
    const created = await f.app.request(
      templates,
      sendJson(f.owner.headers, "POST", {
        name: "Flag unusual orders",
        description: "Looks at each new order.",
        instructions: "Look at the new order and flag anything unusual.",
        schedule: { type: "calendar", hour: 8, minute: 0, daysOfWeek: ["MONDAY"] },
        triggers: [
          {
            source: { kind: "webhook", adapter: "standard", sourceId: teamSource.id },
            eventTypes: ["order.created"],
            conditions: [{ field: "data.total", op: "exists" }],
          },
          { source: { kind: "workspace" }, eventTypes: ["recording.transcript.ready"] },
        ],
      }),
    );
    expect(created.status).toBe(201);
    const { template } = await f.json(created);
    expect(template).toMatchObject({
      name: "Flag unusual orders",
      description: "Looks at each new order.",
      schedule: { type: "calendar", hour: 8, minute: 0, daysOfWeek: ["MONDAY"] },
      maxRunsPerHour: null,
      createdBySubjectId: f.owner.subjectId,
      viewerAccess: "manage",
    });
    expect(template.triggers[0]).toEqual({
      source: { kind: "webhook", adapter: "standard", sourceId: teamSource.id },
      eventTypes: ["order.created"],
      conditions: [{ field: "data.total", op: "exists" }],
      includeOwnEvents: false,
    });

    // Everyone in the workspace finds it; only its saver and admins change it.
    const theirs = (await f.json(await f.app.request(templates, { headers: f.other.headers })))
      .templates as Array<Record<string, unknown>>;
    expect(theirs.map((entry) => [entry.id, entry.viewerAccess])).toEqual([[template.id, "use"]]);
    const one = `${templates}/${template.id}`;
    expect(
      (await f.app.request(one, sendJson(f.other.headers, "PATCH", { name: "Mine now" }))).status,
    ).toBe(403);
    expect((await f.app.request(one, sendJson(f.other.headers, "DELETE"))).status).toBe(403);
    const renamed = await f.app.request(
      one,
      sendJson(f.owner.headers, "PATCH", { name: "Unusual orders", schedule: null }),
    );
    expect(renamed.status).toBe(200);
    expect((await f.json(renamed)).template).toMatchObject({
      name: "Unusual orders",
      description: "Looks at each new order.",
      instructions: "Look at the new order and flag anything unusual.",
      schedule: null,
    });
    expect((await f.app.request(one, sendJson(f.service, "DELETE"))).status).toBe(200);
    expect((await f.app.request(one, sendJson(f.owner.headers, "DELETE"))).status).toBe(404);
    expect(
      (await f.json(await f.app.request(templates, { headers: f.owner.headers }))).templates,
    ).toEqual([]);
  });

  test("a template names only a source shared with the workspace, of its trigger's kind", async () => {
    const f = await fixture({ enabled: true });
    const templates = `/v1/workspaces/${f.workspace.id}/automation-templates`;
    const source = async (visibility: "private" | "workspace") =>
      (
        await f.json(
          await f.app.request(
            f.sources,
            sendJson(f.owner.headers, "POST", {
              kind: "webhook",
              adapter: "standard",
              name: "Orders",
              visibility,
            }),
          ),
        )
      ).source as { id: string };
    const save = async (trigger: Record<string, unknown>) =>
      await f.app.request(
        templates,
        sendJson(f.owner.headers, "POST", {
          name: "Orders",
          instructions: "Look at the order.",
          triggers: [{ eventTypes: ["order.created"], ...trigger }],
        }),
      );
    const mine = await source("private");
    const team = await source("workspace");
    expect(
      (await save({ source: { kind: "webhook", adapter: "standard", sourceId: mine.id } })).status,
    ).toBe(422);
    expect(
      (await save({ source: { kind: "webhook", adapter: "linear", sourceId: team.id } })).status,
    ).toBe(422);
    expect((await save({ source: { kind: "webhook" } })).status).toBe(400);
    expect((await save({ source: { kind: "mcp" } })).status).toBe(400);
    expect((await save({ source: { kind: "github", adapter: "standard" } })).status).toBe(400);
    expect(
      (await save({ source: { kind: "webhook", adapter: "standard", sourceId: team.id } })).status,
    ).toBe(201);
    // A template has no time zone: the person using it brings theirs.
    const zoned = await f.app.request(
      templates,
      sendJson(f.owner.headers, "POST", {
        name: "Brief",
        instructions: "Summarize yesterday.",
        schedule: { type: "calendar", hour: 8, minute: 0, timeZone: "Europe/Oslo" },
      }),
    );
    expect(zoned.status).toBe(400);
  });
});
