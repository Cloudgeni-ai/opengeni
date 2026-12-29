import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import { createRealtimeVoiceBilling, settleVoiceInputUsage } from "@opengeni/core";
import type { Settings } from "@opengeni/config";
import {
  activateSessionRealtimeConnectionInTransaction,
  applyCreditDebitAfterUse,
  applyCreditLedgerEntry,
  bootstrapWorkspace,
  claimSessionRealtimeConnectionInTransaction,
  completeSessionRealtimeConnectionInTransaction,
  createDb,
  createSession,
  getBillingBalance,
  getWorkspaceUsage,
  listUsageEvents,
  recordSessionRealtimeUnbilledCosts,
  renewSessionRealtimeInTransaction,
  setMemberAllowance,
  setWorkspaceAllowance,
  updateOrganizationPrivacyPreferences,
  updateWorkspaceSettings,
  upsertOrganizationPlan,
  withBillingOriginOverride,
  withWorkspaceSessionActivityRls,
  type DbClient,
} from "@opengeni/db";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";

import { registerSessionRoutes } from "../src/routes/sessions";
import { registerWorkspaceRoutes } from "../src/routes/workspaces";
import { insufficientCreditsHttpError } from "../src/http/api-error";

const DELEGATION_SECRET = "realtime-voice-billing-secret-with-32-bytes";
const AZURE_MODEL = "opengeni-azure/gpt-live-1";
// 50,000 micros/minute + 5% margin = 52,500 credit micros per started minute.
const MINUTE = 52_500;

const pricedSettings = testSettings({
  productAccessMode: "managed",
  billingMode: "stripe",
  subscriptionPlansEnabled: true,
  byokPlatformFeeBps: 0,
  delegationSecret: DELEGATION_SECRET,
  vercelAiGatewayApiKey: "gateway-test-key",
  azureLiveEndpoint: "https://voice.example.test",
  azureLiveApiKey: "synthetic-azure-key",
  azureLivePricingJson: JSON.stringify({ microsPerMinute: 50_000, marginBps: 500 }),
  aiGatewayRealtimePricingJson: JSON.stringify({
    "openai/gpt-realtime-2.1": { microsPerMinute: 50_000, marginBps: 500 },
  }),
});

let shared: SharedTestDatabase;
let client: DbClient;
let providerCalls = 0;
let openAiLiveRequests: Request[] = [];

setDefaultTimeout(60_000);

function appFor(settings: Settings): Hono {
  const noop = async () => undefined;
  const workflowClient = {
    signalUserMessage: noop,
    wakeSessionWorkflow: noop,
    requestSessionWorkflowWakeDispatch: noop,
    signalApprovalDecision: noop,
    signalSessionControl: noop,
    syncScheduledTask: noop,
    deleteScheduledTaskSchedule: noop,
    triggerScheduledTask: noop,
  } as unknown as SessionWorkflowClient;
  const deps = {
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient,
    githubStateSecret: "test",
    objectStorage: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
    codexFetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      providerCalls += 1;
      if (request.url === "https://voice.example.test/openai/v1/live/sessions") {
        return Response.json({
          session: { id: "live_session_fixture" },
          transport: {
            sdp: "v=0\r\na=answer:azure-fixture\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
          },
        });
      }
      if (
        request.url === "https://api.openai.com/v1/live/sessions" ||
        request.url === "https://eu.api.openai.com/v1/live/sessions"
      ) {
        openAiLiveRequests.push(request.clone());
        return Response.json(
          {
            session: { id: "live_session_openai_fixture" },
            transport: {
              sdp: "v=0\r\na=answer:openai-fixture\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=recvonly\r\n",
            },
          },
          { status: 201 },
        );
      }
      if (request.url.endsWith("/v1/realtime/client-secrets")) {
        return Response.json({ token: "vcst_test_token", expiresAt: 2_000_000_000 });
      }
      throw new Error(`unexpected provider request ${request.url}`);
    },
  } as unknown as ApiRouteDeps;
  const app = new Hono();
  app.onError((error, c) => {
    const refusal = insufficientCreditsHttpError(error);
    if (refusal)
      return c.json(
        { error: { code: refusal.code, message: refusal.message, details: refusal.details } },
        refusal.status,
      );
    throw error;
  });
  registerSessionRoutes(app, deps);
  registerWorkspaceRoutes(app, deps);
  return app;
}

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("api-realtime-voice-billing");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture(credits = 0) {
  const suffix = crypto.randomUUID();
  const subjectId = `user:${suffix}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `realtime-billing-account-${suffix}`,
    accountName: "Realtime billing",
    workspaceExternalSource: "test",
    workspaceExternalId: `realtime-billing-workspace-${suffix}`,
    workspaceName: "Realtime billing",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  if (credits > 0) {
    await applyCreditLedgerEntry(client.db, {
      accountId: grant.accountId,
      amountMicros: credits,
      type: "grant",
      idempotencyKey: `grant:${suffix}`,
    });
  }
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "initial",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId,
    principalKind: "human_session",
    permissions: ["sessions:read", "sessions:control", "workspace:read"],
    exp: Math.floor(Date.now() / 1_000) + 3_600,
  });
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    subjectId,
    base: `http://x/v1/workspaces/${grant.workspaceId}/sessions/${session.id}/realtime`,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  };
}

function ownerProof(model: string) {
  return {
    operationId: crypto.randomUUID(),
    browserInstanceId: `browser-${crypto.randomUUID()}`,
    ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
    model,
  };
}

async function begin(app: Hono, value: Awaited<ReturnType<typeof fixture>>, model: string) {
  const proof = ownerProof(model);
  const response = await app.request(value.base, {
    method: "POST",
    headers: value.headers,
    body: JSON.stringify(proof),
  });
  return { proof, response };
}

async function costEvents(value: Awaited<ReturnType<typeof fixture>>) {
  const rows = await listUsageEvents(client.db, {
    accountId: value.accountId,
    workspaceId: value.workspaceId,
    limit: 100,
  });
  return rows.filter(
    (row) => row.eventType === "model.cost" && row.sourceResourceType === "voice_realtime",
  );
}

describe("deployment-funded realtime voice credits (real PostgreSQL)", () => {
  test("refuses unfunded hosted starts and API subscription starts", async () => {
    const app = appFor(pricedSettings);
    const value = await fixture(0);
    const refused = await begin(app, value, AZURE_MODEL);
    expect(refused.response.status).toBe(402);
    expect(await refused.response.json()).toMatchObject({ code: "insufficient_credits" });
    const gateway = await begin(app, value, "opengeni-gateway/openai/gpt-realtime-2.1");
    expect(gateway.response.status).toBe(402);
    // Connected subscriptions cannot fund an API-origin call, regardless of credits.
    const codex = await begin(app, value, "gpt-live-1-boulder-alpha");
    expect(codex.response.status).toBe(403);
    expect(await codex.response.json()).toMatchObject({
      error: { details: { code: "subscription_api_unavailable" } },
    });

    const catalog = await app.request(
      `http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`,
      { headers: value.headers },
    );
    expect(catalog.status).toBe(200);
    const models = ((await catalog.json()) as { models: Array<Record<string, unknown>> }).models;
    const hosted = models.filter((model) => model.provider === "OpenGeni");
    expect(hosted.map((model) => model.id)).toEqual([AZURE_MODEL]);
    expect(hosted[0]).toMatchObject({
      available: false,
      unavailableCode: "insufficient_credits",
    });
    for (const model of models.filter((entry) => String(entry.provider).startsWith("Connected "))) {
      expect(model).toMatchObject({
        available: false,
        unavailableCode: "subscription_api_unavailable",
      });
    }
  });

  test.each(["gpt-live-1-boulder-alpha", "supergrok/grok-voice-think-fast-2.0"])(
    "%s requires a paid app plan without charging credits",
    async (model) => {
      const app = appFor(pricedSettings);
      for (const [key, status, allowed] of [
        [null, "active", false],
        ["free", "active", false],
        ["pro", "past_due", false],
        ["pro", "active", true],
        ["max", "active", true],
      ] as const) {
        const value = await fixture(0);
        if (key)
          await upsertOrganizationPlan(client.db, {
            accountId: value.accountId,
            planKey: key,
            status,
            ...(key === "free" ? {} : { stripeSubscriptionId: `sub_${crypto.randomUUID()}` }),
            currentPeriodStart: new Date(Date.now() - 1000),
            currentPeriodEnd: new Date(Date.now() + 3_600_000),
          });
        const callsBefore = providerCalls;
        const started = await withBillingOriginOverride("app", () => begin(app, value, model));
        expect(started.response.status).toBe(allowed ? 201 : 402);
        if (!allowed)
          expect(await started.response.json()).toMatchObject({
            error: {
              details: { code: "subscription_plan_required", action: { type: "upgrade_plan" } },
            },
          });
        expect(providerCalls).toBe(callsBefore);
        expect(await costEvents(value)).toEqual([]);
        expect((await getBillingBalance(client.db, value.accountId)).balanceMicros).toBe(0);
        const api = await begin(app, value, model);
        expect(api.response.status).toBe(403);
      }
    },
  );

  test("promotional chat-only credits are named instead of reported as no credits", async () => {
    const app = appFor(pricedSettings);
    const value = await fixture(0);
    await applyCreditLedgerEntry(client.db, {
      accountId: value.accountId,
      amountMicros: 10_000_000,
      type: "grant",
      eligibleModelIds: ["gpt-chat-only"],
      idempotencyKey: `promo:${value.accountId}`,
    });
    // A person in the app (the app's own sign-in fixes this scope in production).
    const refused = await withBillingOriginOverride("app", () => begin(app, value, AZURE_MODEL));
    expect(refused.response.status).toBe(402);
    expect(await refused.response.json()).toMatchObject({
      code: "insufficient_credits",
      message: "Promotional credits don't cover live voice. Add credits to use it.",
    });
    // The fixture's own delegated token is API use: it is told credits pay.
    const api = await begin(app, value, AZURE_MODEL);
    expect(api.response.status).toBe(402);
    expect(await api.response.json()).toMatchObject({
      code: "insufficient_credits",
      message: "API usage uses credits, not your plan credit.",
    });
    const catalog = await withBillingOriginOverride("app", () =>
      app.request(`http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`, {
        headers: value.headers,
      }),
    );
    const models = ((await catalog.json()) as { models: Array<Record<string, unknown>> }).models;
    expect(models.find((model) => model.provider === "OpenGeni")).toMatchObject({
      available: false,
      unavailableCode: "insufficient_credits",
      unavailableReason: "Promotional credits don't cover live voice. Add credits to use it.",
    });
  });

  test.each(["gpt-live-1-boulder-alpha", "supergrok/grok-voice-think-fast-2.0"])(
    "%s rechecks API origin and plan before negotiating an already-started app call",
    async (model) => {
      const app = appFor(pricedSettings);
      for (const origin of ["api", "app"] as const) {
        const value = await fixture(0);
        const plan = {
          accountId: value.accountId,
          planKey: "pro",
          stripeSubscriptionId: `sub_${crypto.randomUUID()}`,
          currentPeriodStart: new Date(Date.now() - 1000),
          currentPeriodEnd: new Date(Date.now() + 3_600_000),
        };
        await upsertOrganizationPlan(client.db, { ...plan, status: "active" });
        const started = await withBillingOriginOverride("app", () => begin(app, value, model));
        expect(started.response.status).toBe(201);
        const { mode } = (await started.response.json()) as {
          mode: { id: string; version: number; connectionEpoch: number };
        };
        if (origin === "app")
          await upsertOrganizationPlan(client.db, { ...plan, status: "past_due" });
        const webrtc = model === "gpt-live-1-boulder-alpha";
        const callsBefore = providerCalls;
        const refused = await withBillingOriginOverride(origin, () =>
          app.request(`${value.base}/${webrtc ? "webrtc" : "websocket"}`, {
            method: "POST",
            headers: value.headers,
            body: JSON.stringify({
              realtimeId: mode.id,
              operationId: crypto.randomUUID(),
              browserInstanceId: started.proof.browserInstanceId,
              ownerKey: started.proof.ownerKey,
              expectedVersion: mode.version,
              expectedConnectionEpoch: mode.connectionEpoch,
              rotate: false,
              ...(webrtc ? { sdp: "v=0\r\na=offer:fixture\r\n", version: "v3" } : {}),
            }),
          }),
        );
        expect(refused.status).toBe(origin === "api" ? 403 : 402);
        expect(await refused.json()).toMatchObject({
          error: {
            details: {
              code:
                origin === "api" ? "subscription_api_unavailable" : "subscription_plan_required",
            },
          },
        });
        expect(providerCalls).toBe(callsBefore);
        const rows =
          await shared.admin`select state from session_realtime_connections where realtime_id = ${mode.id}::uuid`;
        expect(rows.map((row) => row.state)).toEqual(["failed"]);
        await upsertOrganizationPlan(client.db, { ...plan, status: "active" });
        const [current] =
          await shared.admin`select version, connection_epoch from session_realtime_modes where id = ${mode.id}::uuid`;
        const retry = await withBillingOriginOverride("app", () =>
          app.request(`${value.base}/${webrtc ? "webrtc" : "websocket"}`, {
            method: "POST",
            headers: value.headers,
            body: JSON.stringify({
              realtimeId: mode.id,
              operationId: crypto.randomUUID(),
              browserInstanceId: started.proof.browserInstanceId,
              ownerKey: started.proof.ownerKey,
              expectedVersion: current!.version,
              expectedConnectionEpoch: current!.connection_epoch,
              rotate: true,
              ...(webrtc ? { sdp: "v=0\r\na=offer:fixture\r\n", version: "v3" } : {}),
            }),
          }),
        );
        // This fixture has no provider connection. Its corrected retry must
        // pass admission and claim a new operation, not remain wedged in the old one.
        expect(await retry.text()).not.toContain("REALTIME_CONNECTION_ACTIVE");
        expect(
          (
            await shared.admin`select id from session_realtime_connections where realtime_id = ${mode.id}::uuid`
          ).length,
        ).toBe(2);
      }
    },
  );

  test("an API caller cannot spend signup credits on live voice", async () => {
    // The fixture's delegated token is a product on the SDK: API use, which
    // spends credits only.
    const app = appFor(pricedSettings);
    const value = await fixture(0);
    await applyCreditLedgerEntry(client.db, {
      accountId: value.accountId,
      amountMicros: 2 * MINUTE,
      type: "grant",
      eligibleModelIds: ["gpt-chat-only"],
      sourceType: "verified_signup_trial",
      sourceId: value.subjectId,
      idempotencyKey: `verified-signup-trial:v1:${value.accountId}`,
      metadata: { campaign: "verified_signup_trial_v1", creditOfferLabel: "Signup credits" },
    });
    const refused = await begin(app, value, AZURE_MODEL);
    expect(refused.response.status).toBe(402);
    expect(await costEvents(value)).toHaveLength(0);
  });

  test("signup trial credits make live voice available and pay for its minutes", async () => {
    // A person in the app (the app's own sign-in fixes this scope in production).
    await withBillingOriginOverride("app", () => signupTrialVoice());
  });

  async function signupTrialVoice() {
    const app = appFor(pricedSettings);
    const value = await fixture(0);
    // Signup credits stay scoped to chat models for model usage, yet pay for voice.
    await applyCreditLedgerEntry(client.db, {
      accountId: value.accountId,
      amountMicros: 2 * MINUTE,
      type: "grant",
      eligibleModelIds: ["gpt-chat-only"],
      sourceType: "verified_signup_trial",
      sourceId: value.subjectId,
      idempotencyKey: `verified-signup-trial:v1:${value.accountId}`,
      metadata: { campaign: "verified_signup_trial_v1", creditOfferLabel: "Signup credits" },
    });
    const catalog = await app.request(
      `http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`,
      { headers: value.headers },
    );
    const models = ((await catalog.json()) as { models: Array<Record<string, unknown>> }).models;
    expect(models.find((model) => model.provider === "OpenGeni")).toMatchObject({
      id: AZURE_MODEL,
      available: true,
      unavailableReason: null,
      unavailableCode: null,
      recommended: true,
    });

    const started = await begin(app, value, AZURE_MODEL);
    expect(started.response.status).toBe(201);
    const mode = (
      (await started.response.json()) as {
        mode: { id: string; version: number; connectionEpoch: number };
      }
    ).mode;
    const negotiated = await app.request(`${value.base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify({
        realtimeId: mode.id,
        operationId: crypto.randomUUID(),
        browserInstanceId: started.proof.browserInstanceId,
        ownerKey: started.proof.ownerKey,
        expectedVersion: mode.version,
        expectedConnectionEpoch: mode.connectionEpoch,
        rotate: false,
        sdp: "v=0\r\na=offer:fixture\r\n",
        version: "v3",
      }),
    });
    expect(negotiated.status).toBe(200);
    // The first started minute is charged to the signup grant, not general credit.
    const balance = await getBillingBalance(client.db, value.accountId);
    expect(balance.balanceMicros).toBe(MINUTE);
    expect(balance.generalBalanceMicros).toBe(0);
    expect(balance.promotionalCredits).toEqual([
      expect.objectContaining({ remainingMicros: MINUTE, coversVoice: true }),
    ]);
    expect(await costEvents(value)).toHaveLength(1);
  }

  test("an enabled provider without pricing is neither offered nor startable", async () => {
    const app = appFor({ ...pricedSettings, azureLivePricingJson: undefined });
    const value = await fixture(1_000_000);
    const refused = await begin(app, value, AZURE_MODEL);
    expect(refused.response.status).toBe(409);
    expect(await refused.response.json()).toMatchObject({
      error: { code: "realtime_voice_unavailable", details: { reason: "pricing_unconfigured" } },
    });
    const catalog = await app.request(
      `http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`,
      { headers: value.headers },
    );
    const models = ((await catalog.json()) as { models: Array<Record<string, unknown>> }).models;
    // Azure is unpriced, so the priced managed Gateway model is offered instead.
    expect(
      models.filter((model) => model.provider === "OpenGeni").map((model) => model.id),
    ).toEqual(["opengeni-gateway/openai/gpt-realtime-2.1"]);
    expect(models.find((model) => model.provider === "OpenGeni")).toMatchObject({
      available: true,
    });
  });

  test("a deployment lists and starts exactly the Azure versions it names", async () => {
    const value = await fixture(10 * MINUTE);
    const offered = async (settings: Settings) => {
      const response = await appFor(settings).request(
        `http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`,
        { headers: value.headers },
      );
      const { models } = (await response.json()) as {
        models: Array<{ id: string; label: string; provider: string; recommended: boolean }>;
      };
      return models
        .filter((model) => model.provider === "OpenGeni")
        .map((model) => [model.id, model.label, model.recommended]);
    };
    const v1 = [AZURE_MODEL, "GPT Live 1", true];
    expect(await offered(pricedSettings)).toEqual([v1]);
    const only12 = { ...pricedSettings, azureLive12Deployment: "live-12" };
    expect(await offered(only12)).toEqual([["opengeni-azure/gpt-live-1.2", "GPT Live 1.2", true]]);
    // Version 1 stays first, for apps that don't know the newer id.
    expect(await offered({ ...only12, azureLiveDeployment: "live-1" })).toEqual([
      v1,
      ["opengeni-azure/gpt-live-1.2", "GPT Live 1.2", false],
    ]);
    const refused = await begin(appFor(only12), value, AZURE_MODEL);
    expect(refused.response.status).toBe(409);
    const started = await begin(appFor(only12), value, "opengeni-azure/gpt-live-1.2");
    expect(started.response.status).toBe(201);
    expect(await started.response.json()).toMatchObject({
      mode: { model: "opengeni-azure/gpt-live-1.2" },
    });
  });

  test("an EU-only workspace gets each Azure version only on that version's own EU declaration", async () => {
    const V12 = "opengeni-azure/gpt-live-1.2";
    const residency = {
      geography: "eu",
      deploymentType: "azure_data_zone",
      regions: ["swedencentral"],
      evidence: {
        source: "operator_declaration",
        reference: "Operator-declared EU deployment",
        verifiedAt: "2026-12-26",
      },
    };
    const declared = (routes: Record<string, string>) =>
      appFor({
        ...pricedSettings,
        azureLiveDeployment: "live-1",
        azureLive12Deployment: "live-12",
        sideFeatureResidencyJson: JSON.stringify(
          Object.fromEntries(
            Object.entries(routes).map(([route, deployment]) => [
              route,
              { endpoint: pricedSettings.azureLiveEndpoint, deployment, residency },
            ]),
          ),
        ),
      });
    const cases = [
      { app: declared({}), eu: [] },
      { app: declared({ "realtime_voice.azure_live": "live-1" }), eu: [AZURE_MODEL] },
      { app: declared({ "realtime_voice.azure_live_1_2": "live-12" }), eu: [V12] },
      // Naming the other version's deployment covers neither.
      {
        app: declared({
          "realtime_voice.azure_live": "live-12",
          "realtime_voice.azure_live_1_2": "live-1",
        }),
        eu: [],
      },
    ];
    for (const { app, eu } of cases) {
      for (const model of [AZURE_MODEL, V12]) {
        const value = await fixture(10 * MINUTE);
        await shared.admin`insert into organization_inference_residency
          (account_id, eu_only, version, updated_by_subject_id)
          values (${value.accountId}, true, 1, ${value.subjectId})`;
        // Each is also refused as the workspace's saved default, and when an
        // app asks for it by name, as it does for an earlier pick.
        await updateWorkspaceSettings(client.db, value.workspaceId, {
          realtimeDefaultModel: model,
        });
        const response = await app.request(
          `http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`,
          { headers: value.headers },
        );
        const { models } = (await response.json()) as { models: Array<Record<string, unknown>> };
        const allowed = eu.includes(model);
        expect(models.find((candidate) => candidate.id === model)).toMatchObject({
          workspaceDefault: true,
          available: allowed,
          unavailableCode: allowed ? null : "region_restricted",
        });
        const calls = providerCalls;
        const { response: started } = await begin(app, value, model);
        if (allowed) expect(started.status).toBe(201);
        else expect(await started.text()).toContain("region_restricted");
        expect(providerCalls).toBe(calls);
      }
    }
  });

  test("bills each started minute once per connection and stops at a zero balance", async () => {
    const app = appFor(pricedSettings);
    const value = await fixture(3 * MINUTE);
    const started = await begin(app, value, AZURE_MODEL);
    expect(started.response.status).toBe(201);
    const mode = (
      (await started.response.json()) as {
        mode: { id: string; version: number; connectionEpoch: number };
      }
    ).mode;
    const proof = started.proof;
    const negotiated = await app.request(`${value.base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify({
        realtimeId: mode.id,
        operationId: crypto.randomUUID(),
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: mode.version,
        expectedConnectionEpoch: mode.connectionEpoch,
        rotate: false,
        sdp: "v=0\r\na=offer:fixture\r\n",
        version: "v3",
      }),
    });
    expect(negotiated.status).toBe(200);
    // The first started minute is billed when the provider connection is issued.
    expect((await getBillingBalance(client.db, value.accountId)).balanceMicros).toBe(2 * MINUTE);
    expect(await costEvents(value)).toHaveLength(1);

    // A heartbeat in the same minute bills nothing new and extends the lease.
    const heartbeat = await app.request(`${value.base}/${mode.id}/heartbeat`, {
      method: "PATCH",
      headers: value.headers,
      body: JSON.stringify({
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: mode.version,
      }),
    });
    expect(heartbeat.status).toBe(200);
    const renewed = (await heartbeat.json()) as {
      mode: { version: number };
      stop?: unknown;
    };
    expect(renewed.stop).toBeUndefined();
    expect(renewed.mode.version).toBe(mode.version + 1);
    expect(await costEvents(value)).toHaveLength(1);

    // Two more minutes observed through owner heartbeats (server clock).
    let version = renewed.mode.version;
    const base = Date.now();
    for (const offset of [25_000, 50_000, 75_000, 100_000, 125_000]) {
      const result = await withWorkspaceSessionActivityRls(client.db, value.workspaceId, (db) =>
        renewSessionRealtimeInTransaction(db, {
          workspaceId: value.workspaceId,
          sessionId: value.sessionId,
          realtimeId: mode.id,
          ownerSubjectId: value.subjectId,
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          expectedVersion: version,
          now: new Date(base + offset),
        }),
      );
      version = result.mode.version;
    }
    const billing = createRealtimeVoiceBilling({ db: client.db, settings: pricedSettings });
    const settleInput = {
      workspaceId: value.workspaceId,
      sessionId: value.sessionId,
      realtimeId: mode.id,
      callerSubjectId: value.subjectId,
      attribution: { kind: "human" as const, initiatingHumanSubjectId: value.subjectId },
      now: new Date(base + 125_000),
    };
    const [first, second] = await Promise.all([
      billing.settle(settleInput),
      billing.settle(settleInput),
    ]);
    // Concurrent settlement charges each (connection, minute) exactly once.
    expect(first.debitedMicros + second.debitedMicros).toBe(2 * MINUTE);
    expect(await costEvents(value)).toHaveLength(3);
    expect((await getBillingBalance(client.db, value.accountId)).balanceMicros).toBe(0);
    expect(first.stop?.code ?? second.stop?.code).toBe("insufficient_credits");
  });

  test.each(["gateway", "websocket"])(
    "%s settles before responding; a zero-balance heartbeat stops without renewing the lease or re-minting",
    async (route) => {
      const app = appFor(pricedSettings);
      const value = await fixture(MINUTE);
      const started = await begin(app, value, "opengeni-gateway/openai/gpt-realtime-2.1");
      expect(started.response.status).toBe(201);
      const mode = (
        (await started.response.json()) as {
          mode: { id: string; version: number; connectionEpoch: number; leaseExpiresAt: string };
        }
      ).mode;
      const proof = started.proof;
      const minted = await app.request(`${value.base}/${route}`, {
        method: "POST",
        headers: value.headers,
        body: JSON.stringify({
          realtimeId: mode.id,
          operationId: crypto.randomUUID(),
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          expectedVersion: mode.version,
          expectedConnectionEpoch: mode.connectionEpoch,
          rotate: false,
        }),
      });
      expect(minted.status).toBe(200);
      // No heartbeat or polling wait is needed to persist the first-minute debit.
      expect((await getBillingBalance(client.db, value.accountId)).balanceMicros).toBe(0);

      const heartbeat = await app.request(`${value.base}/${mode.id}/heartbeat`, {
        method: "PATCH",
        headers: value.headers,
        body: JSON.stringify({
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          expectedVersion: mode.version,
        }),
      });
      expect(heartbeat.status).toBe(200);
      const body = (await heartbeat.json()) as {
        mode: { version: number; leaseExpiresAt: string; state: string };
        stop?: { code: string; message: string };
      };
      expect(body.stop).toMatchObject({ code: "insufficient_credits" });
      expect(body.mode.state).toBe("active");
      expect(body.mode.version).toBe(mode.version);
      expect(body.mode.leaseExpiresAt).toBe(mode.leaseExpiresAt);

      const calls = providerCalls;
      const rotated = await app.request(`${value.base}/${route}`, {
        method: "POST",
        headers: value.headers,
        body: JSON.stringify({
          realtimeId: mode.id,
          operationId: crypto.randomUUID(),
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          expectedVersion: mode.version,
          expectedConnectionEpoch: mode.connectionEpoch,
          rotate: true,
        }),
      });
      expect(rotated.status).toBe(402);
      expect(await rotated.json()).toMatchObject({ code: "insufficient_credits" });
      expect(providerCalls).toBe(calls);

      const ended = await app.request(`${value.base}/${mode.id}`, {
        method: "DELETE",
        headers: value.headers,
        body: JSON.stringify({
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          expectedVersion: mode.version,
          reason: "user_stop",
        }),
      });
      expect(ended.status).toBe(200);
      // One connection, observed for under a minute: exactly one minute billed.
      expect(await costEvents(value)).toHaveLength(1);
    },
  );
});

describe("GPT-Live on the OpenAI API with live video (real PostgreSQL)", () => {
  // 50,000 voice + 5% = 52,500 per started minute; video minutes cost 70,000,
  // so their uplift is 20,000 + 5% = 21,000.
  const VIDEO_UPLIFT = 21_000;
  const openAiSettings = testSettings({
    ...pricedSettings,
    openaiLiveApiKey: "sk-synthetic-openai",
    openaiLiveRegion: "us",
    openaiLiveStandbyIdleSeconds: 30,
    openaiLivePricingJson: JSON.stringify({
      "gpt-live-1.2": { microsPerMinute: 50_000, videoMicrosPerMinute: 70_000, marginBps: 500 },
    }),
  });
  const MODEL = "opengeni-openai/gpt-live-1.2";

  test("the catalog offers GPT-Live 1.2 with video and standby in place of the managed Gateway models", async () => {
    const app = appFor(openAiSettings);
    const value = await fixture(MINUTE);
    const response = await app.request(
      `http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`,
      { headers: value.headers },
    );
    expect(response.status).toBe(200);
    const catalog = (await response.json()) as {
      models: Array<{
        id: string;
        available: boolean;
        capabilities?: { videoInput: boolean; standby: boolean };
        turnEagerness?: string[];
      }>;
    };
    const live12 = catalog.models.find((model) => model.id === MODEL);
    expect(live12).toMatchObject({
      available: true,
      capabilities: { videoInput: true, standby: true },
      turnEagerness: ["low", "medium", "high"],
    });
    expect(catalog.models.some((model) => model.id.startsWith("opengeni-gateway/"))).toBe(false);
    // Without the workspace's own key its OpenAI entries are listed, unavailable.
    expect(
      catalog.models.find((model) => model.id === "workspace-openai/gpt-live-1.2")?.available,
    ).toBe(false);
    // Azure stays voice only.
    expect(catalog.models.find((model) => model.id === AZURE_MODEL)?.capabilities?.videoInput).toBe(
      false,
    );
  });

  test("negotiates on the OpenAI API and bills video minutes at the video rate", async () => {
    const app = appFor(openAiSettings);
    const value = await fixture(10 * MINUTE);
    openAiLiveRequests = [];
    const started = await begin(app, value, MODEL);
    expect(started.response.status).toBe(201);
    const mode = (
      (await started.response.json()) as {
        mode: { id: string; version: number; connectionEpoch: number };
      }
    ).mode;
    const proof = started.proof;
    const negotiated = await app.request(`${value.base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify({
        realtimeId: mode.id,
        operationId: crypto.randomUUID(),
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: mode.version,
        expectedConnectionEpoch: mode.connectionEpoch,
        rotate: false,
        sdp: "v=0\r\na=offer:fixture\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n",
        version: "v3",
      }),
    });
    expect(negotiated.status).toBe(200);
    expect(((await negotiated.json()) as { model: string }).model).toBe(MODEL);
    expect(openAiLiveRequests).toHaveLength(1);
    const providerRequest = openAiLiveRequests[0]!;
    expect(providerRequest.headers.get("authorization")).toBe("Bearer sk-synthetic-openai");
    const body = (await providerRequest.json()) as {
      session: Record<string, unknown>;
      transport: { type: string; sdp: string };
    };
    expect(body.transport.type).toBe("webrtc");
    expect(body.transport.sdp).toContain("m=video");
    expect(body.session).toMatchObject({
      model: "gpt-live-1.2",
      delegation: { type: "client" },
      wake_policy: { type: "speech" },
      idle_timeout_s: 30,
    });
    // Nothing saved in the voice settings: the provider's own defaults
    // (voice marin, medium reply timing) apply, so neither is sent.
    expect(body.session).not.toHaveProperty("audio");
    expect(body.session).not.toHaveProperty("speech_eagerness");
    expect(typeof body.session.instructions).toBe("string");
    // First started minute, billed when the connection is issued.
    expect((await getBillingBalance(client.db, value.accountId)).balanceMicros).toBe(9 * MINUTE);

    // Heartbeats inside the 30 s lease. Video on from 70 s to 95 s (server
    // clock), then off: only the second started minute shared video.
    let version = mode.version;
    const base = Date.now();
    for (const [offset, videoActive] of [
      [25_000, false],
      [50_000, false],
      [70_000, true],
      [95_000, false],
      [120_000, false],
      [145_000, false],
    ] as const) {
      const result = await withWorkspaceSessionActivityRls(client.db, value.workspaceId, (db) =>
        renewSessionRealtimeInTransaction(db, {
          workspaceId: value.workspaceId,
          sessionId: value.sessionId,
          realtimeId: mode.id,
          ownerSubjectId: value.subjectId,
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          expectedVersion: version,
          videoActive,
          now: new Date(base + offset),
        }),
      );
      version = result.mode.version;
    }
    const billing = createRealtimeVoiceBilling({ db: client.db, settings: openAiSettings });
    const settleInput = {
      workspaceId: value.workspaceId,
      sessionId: value.sessionId,
      realtimeId: mode.id,
      callerSubjectId: value.subjectId,
      attribution: { kind: "human" as const, initiatingHumanSubjectId: value.subjectId },
      now: new Date(base + 145_000),
    };
    const [first, second] = await Promise.all([
      billing.settle(settleInput),
      billing.settle(settleInput),
    ]);
    // Two more voice minutes, and one video uplift, each charged exactly once.
    expect(first.debitedMicros + second.debitedMicros).toBe(2 * MINUTE + VIDEO_UPLIFT);
    const events = await costEvents(value);
    expect(events).toHaveLength(4);
    const video = events.filter((event) => event.sourceResourceId.endsWith(":video"));
    expect(video).toHaveLength(1);
    expect(video[0]!.quantity).toBe(VIDEO_UPLIFT);
    expect((await getBillingBalance(client.db, value.accountId)).balanceMicros).toBe(
      7 * MINUTE - VIDEO_UPLIFT,
    );
  });

  test("EU-only lists GPT-Live 1.2 as region restricted and refuses to start it", async () => {
    const euSettings = testSettings({ ...openAiSettings, requiredModelGeography: "eu" });
    const app = appFor(euSettings);
    const value = await fixture(MINUTE);
    const response = await app.request(
      `http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`,
      { headers: value.headers },
    );
    const catalog = (await response.json()) as {
      models: Array<{ id: string; available: boolean; unavailableReason: string | null }>;
    };
    expect(catalog.models.find((model) => model.id === MODEL)?.available).toBe(false);
    const started = await begin(app, value, MODEL);
    expect(started.response.status).not.toBe(201);
  });
});

describe("live voice counts against the member's usage allowance (real PostgreSQL)", () => {
  // The workspace allows ten minutes; the member who talks is allowed one.
  async function memberFixture() {
    const value = await fixture(10 * MINUTE);
    const personalWorkspaceId = crypto.randomUUID();
    await shared.admin`insert into workspaces (id, account_id, name)
      values (${personalWorkspaceId}, ${value.accountId}, 'Personal')`;
    await shared.admin`insert into organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id)
      values (${value.accountId}, ${value.subjectId}, 'owner', 'active', ${personalWorkspaceId})`;
    const scope = {
      accountId: value.accountId,
      workspaceId: value.workspaceId,
      actorSubjectId: value.subjectId,
    };
    await setWorkspaceAllowance(client.db, {
      ...scope,
      includedCredits: 10 * MINUTE,
      period: "monthly",
      expectedVersion: 0,
    });
    await setMemberAllowance(client.db, {
      ...scope,
      subjectId: value.subjectId,
      rule: { credits: MINUTE },
      expectedVersion: 0,
    });
    return value;
  }

  async function usage(value: Awaited<ReturnType<typeof memberFixture>>) {
    const current = await getWorkspaceUsage(client.db, {
      accountId: value.accountId,
      workspaceId: value.workspaceId,
    });
    const member = current.members.find((row) => row.subjectId === value.subjectId);
    return { workspace: current.workspace.used, member: member?.used, status: member?.status };
  }

  async function admitAgain(value: Awaited<ReturnType<typeof memberFixture>>) {
    return await createRealtimeVoiceBilling({ db: client.db, settings: pricedSettings })
      .admit({
        accountId: value.accountId,
        workspaceId: value.workspaceId,
        model: AZURE_MODEL,
        attribution: { kind: "human", initiatingHumanSubjectId: value.subjectId },
      })
      .then(
        () => "admitted",
        (error: unknown) => (error as { code?: string }).code ?? String(error),
      );
  }

  test("a billed minute fills the member's allowance, stops the call and refuses a new one", async () => {
    const app = appFor(pricedSettings);
    const value = await memberFixture();
    const started = await begin(app, value, AZURE_MODEL);
    expect(started.response.status).toBe(201);
    const mode = (
      (await started.response.json()) as {
        mode: { id: string; version: number; connectionEpoch: number };
      }
    ).mode;
    const proof = started.proof;
    const negotiated = await app.request(`${value.base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify({
        realtimeId: mode.id,
        operationId: crypto.randomUUID(),
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: mode.version,
        expectedConnectionEpoch: mode.connectionEpoch,
        rotate: false,
        sdp: "v=0\r\na=offer:fixture\r\n",
        version: "v3",
      }),
    });
    expect(negotiated.status).toBe(200);
    // The first started minute is billed when the provider connection is issued.
    expect(await costEvents(value)).toHaveLength(1);
    expect(await usage(value)).toEqual({ workspace: MINUTE, member: MINUTE, status: "exhausted" });

    const heartbeat = await app.request(`${value.base}/${mode.id}/heartbeat`, {
      method: "PATCH",
      headers: value.headers,
      body: JSON.stringify({
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: mode.version,
      }),
    });
    expect(heartbeat.status).toBe(200);
    const body = (await heartbeat.json()) as { stop?: { code: string } };
    expect(body.stop).toMatchObject({ code: "allowance_exhausted" });
    expect(await admitAgain(value)).toBe("allowance_exhausted");
  });

  test("a live-voice debit without its recorded usage event counts for the workspace only", async () => {
    const value = await memberFixture();
    const sourceId = `${crypto.randomUUID()}:1`;
    // Debit metadata naming a person is not trusted on its own.
    await applyCreditDebitAfterUse(client.db, {
      accountId: value.accountId,
      workspaceId: value.workspaceId,
      type: "voice_realtime_debit",
      amountMicros: MINUTE,
      sourceType: "voice_realtime",
      sourceId,
      idempotencyKey: `credit:voice_realtime_debit:${sourceId}`,
      metadata: { initiatingHumanSubjectId: value.subjectId },
    });
    expect(await usage(value)).toEqual({ workspace: MINUTE, member: 0, status: "ok" });
    expect(await admitAgain(value)).toBe("admitted");
  });

  test("voice input still counts against the member's allowance", async () => {
    const value = await memberFixture();
    await settleVoiceInputUsage(client.db, {
      accountId: value.accountId,
      workspaceId: value.workspaceId,
      providerId: "fixture",
      model: "fixture-transcribe",
      billing: {
        sourceId: crypto.randomUUID(),
        attribution: { kind: "human", initiatingHumanSubjectId: value.subjectId },
      },
      usage: { kind: "duration", seconds: 60 },
      basis: "provider_duration",
      providerCostMicros: 50_000,
      creditCostMicros: MINUTE,
    });
    expect(await usage(value)).toEqual({ workspace: MINUTE, member: MINUTE, status: "exhausted" });
    expect(await admitAgain(value)).toBe("allowance_exhausted");
  });
});

describe("live voice without credit billing counts toward usage allowances (real PostgreSQL)", () => {
  // The configured price per started minute, without the 5% margin.
  const LIST = 50_000;
  const VIDEO_UPLIFT = 20_000;
  const VIDEO_MODEL = "opengeni-openai/gpt-live-1.2";
  const unbilledSettings = testSettings({
    ...pricedSettings,
    billingMode: "disabled",
    usageLimitsMode: "none",
    openaiLiveApiKey: "sk-synthetic-openai",
    openaiLivePricingJson: JSON.stringify({
      "gpt-live-1.2": { microsPerMinute: LIST, videoMicrosPerMinute: 70_000, marginBps: 500 },
    }),
  });
  type Value = Awaited<ReturnType<typeof fixture>>;
  type Call = {
    proof: ReturnType<typeof ownerProof>;
    mode: { id: string; version: number; connectionEpoch: number };
  };

  /** A member's workspace, with an allowance when one is given. */
  async function memberFixture(allowance?: {
    minutes: number;
    memberMinutes?: number;
    unbilledUsage?: "ignore" | "list_price";
  }) {
    const value = await fixture();
    const personalWorkspaceId = crypto.randomUUID();
    await shared.admin`insert into workspaces (id, account_id, name)
      values (${personalWorkspaceId}, ${value.accountId}, 'Personal')`;
    await shared.admin`insert into organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id)
      values (${value.accountId}, ${value.subjectId}, 'owner', 'active', ${personalWorkspaceId})`;
    const scope = {
      accountId: value.accountId,
      workspaceId: value.workspaceId,
      actorSubjectId: value.subjectId,
    };
    if (allowance) {
      await setWorkspaceAllowance(client.db, {
        ...scope,
        includedCredits: allowance.minutes * LIST,
        period: "monthly",
        unbilledUsage: allowance.unbilledUsage ?? "list_price",
        expectedVersion: 0,
      });
    }
    if (allowance?.memberMinutes !== undefined) {
      await setMemberAllowance(client.db, {
        ...scope,
        subjectId: value.subjectId,
        rule: { credits: allowance.memberMinutes * LIST },
        expectedVersion: 0,
      });
    }
    return { ...value, personalWorkspaceId };
  }

  async function connect(app: Hono, value: Value, call: Call, rotate = false) {
    return await app.request(`${value.base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify({
        realtimeId: call.mode.id,
        operationId: crypto.randomUUID(),
        browserInstanceId: call.proof.browserInstanceId,
        ownerKey: call.proof.ownerKey,
        expectedVersion: call.mode.version,
        expectedConnectionEpoch: call.mode.connectionEpoch,
        rotate,
        sdp: "v=0\r\na=offer:fixture\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\nm=video 9 UDP/TLS/RTP/SAVPF 96\r\na=sendonly\r\n",
        version: "v3",
      }),
    });
  }

  async function startCall(app: Hono, value: Value, model = AZURE_MODEL): Promise<Call> {
    const started = await begin(app, value, model);
    expect(started.response.status).toBe(201);
    const { mode } = (await started.response.json()) as { mode: Call["mode"] };
    const call = { proof: started.proof, mode };
    expect((await connect(app, value, call)).status).toBe(200);
    return call;
  }

  /** The owner's heartbeats, by the server's clock, without settling. */
  async function renew(
    value: Value,
    call: Call,
    beats: readonly { now: number; videoActive?: boolean }[],
  ) {
    for (const beat of beats) {
      const result = await withWorkspaceSessionActivityRls(client.db, value.workspaceId, (db) =>
        renewSessionRealtimeInTransaction(db, {
          workspaceId: value.workspaceId,
          sessionId: value.sessionId,
          realtimeId: call.mode.id,
          ownerSubjectId: value.subjectId,
          browserInstanceId: call.proof.browserInstanceId,
          ownerKey: call.proof.ownerKey,
          expectedVersion: call.mode.version,
          videoActive: beat.videoActive,
          now: new Date(beat.now),
        }),
      );
      call.mode.version = result.mode.version;
    }
  }

  function settle(value: Value, call: Call, now: number, settings: Settings = unbilledSettings) {
    return createRealtimeVoiceBilling({ db: client.db, settings }).settle({
      workspaceId: value.workspaceId,
      sessionId: value.sessionId,
      realtimeId: call.mode.id,
      callerSubjectId: value.subjectId,
      attribution: { kind: "human", initiatingHumanSubjectId: value.subjectId },
      now: new Date(now),
    });
  }

  async function heartbeat(app: Hono, value: Value, call: Call) {
    const response = await app.request(`${value.base}/${call.mode.id}/heartbeat`, {
      method: "PATCH",
      headers: value.headers,
      body: JSON.stringify({
        browserInstanceId: call.proof.browserInstanceId,
        ownerKey: call.proof.ownerKey,
        expectedVersion: call.mode.version,
      }),
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { mode: Call["mode"]; stop?: { code: string } };
    call.mode.version = body.mode.version;
    return body;
  }

  async function used(value: Value) {
    const current = await getWorkspaceUsage(client.db, value);
    return {
      workspace: current.workspace.used,
      member: current.members.find((row) => row.subjectId === value.subjectId)?.used,
    };
  }

  /** Nothing was charged or recorded as a charge. */
  async function expectNoCharge(value: Value) {
    expect(await costEvents(value)).toEqual([]);
    const [ledger] = await shared.admin`select count(*)::int as rows from credit_ledger_entries
      where account_id = ${value.accountId}::uuid`;
    expect(ledger!.rows).toBe(0);
  }

  async function storedCosts(call: Call) {
    const rows = await shared.admin`select unbilled_cost_usd_micros as cost
      from session_realtime_connections where realtime_id = ${call.mode.id}::uuid
      order by connection_epoch`;
    return rows.map((row) => (row.cost === null ? null : Number(row.cost)));
  }

  const every25s = (from: number, count: number) =>
    Array.from({ length: count }, (_, index) => ({ now: from + (index + 1) * 25_000 }));

  test("a started minute counts once for the workspace and the owner, however settlements overlap", async () => {
    const app = appFor(unbilledSettings);
    const value = await memberFixture({ minutes: 100 });
    const call = await startCall(app, value);
    expect(await used(value)).toEqual({ workspace: LIST, member: LIST });
    // A heartbeat in the same minute counts nothing new.
    expect((await heartbeat(app, value, call)).stop).toBeUndefined();
    expect(await used(value)).toEqual({ workspace: LIST, member: LIST });

    const base = Date.now();
    await renew(value, call, every25s(base, 5));
    const results = await Promise.all(
      Array.from({ length: 6 }, () => settle(value, call, base + 125_000)),
    );
    expect(results.every((result) => result.stop === null && result.debitedMicros === 0)).toBe(
      true,
    );
    expect(await used(value)).toEqual({ workspace: 3 * LIST, member: 3 * LIST });
    // One settled later but observing less changes nothing.
    await settle(value, call, base + 30_000);
    expect(await used(value)).toEqual({ workspace: 3 * LIST, member: 3 * LIST });
    expect(await storedCosts(call)).toEqual([3 * LIST]);
    // Nor does one that read the call before the others wrote.
    const [connection] = await shared.admin`select id from session_realtime_connections
      where realtime_id = ${call.mode.id}::uuid`;
    for (const costMicros of [LIST, 3 * LIST]) {
      await recordSessionRealtimeUnbilledCosts(client.db, {
        workspaceId: value.workspaceId,
        realtimeId: call.mode.id,
        costs: [{ connectionId: String(connection!.id), costMicros }],
      });
    }
    expect(await storedCosts(call)).toEqual([3 * LIST]);
    // The queue's fold keeps the same totals.
    await shared.admin`select maintain_usage_allowances(1000, 1000)`;
    expect(await used(value)).toEqual({ workspace: 3 * LIST, member: 3 * LIST });
    await expectNoCharge(value);
  });

  test("a reconnect counts its own minutes, and ending the call counts nothing twice", async () => {
    const app = appFor(unbilledSettings);
    const value = await memberFixture({ minutes: 100 });
    const call = await startCall(app, value);
    const [current] = await shared.admin`select version, connection_epoch
      from session_realtime_modes where id = ${call.mode.id}::uuid`;
    call.mode.version = Number(current!.version);
    call.mode.connectionEpoch = Number(current!.connection_epoch);
    expect((await connect(app, value, call, true)).status).toBe(200);
    // One started minute for each provider connection, as with credits.
    expect(await used(value)).toEqual({ workspace: 2 * LIST, member: 2 * LIST });
    const [latest] = await shared.admin`select version from session_realtime_modes
      where id = ${call.mode.id}::uuid`;
    const ended = await app.request(`${value.base}/${call.mode.id}`, {
      method: "DELETE",
      headers: value.headers,
      body: JSON.stringify({
        browserInstanceId: call.proof.browserInstanceId,
        ownerKey: call.proof.ownerKey,
        expectedVersion: Number(latest!.version),
        reason: "user_stop",
      }),
    });
    expect(ended.status).toBe(200);
    await settle(value, call, Date.now() + 600_000);
    expect(await used(value)).toEqual({ workspace: 2 * LIST, member: 2 * LIST });
    expect(await storedCosts(call)).toEqual([LIST, LIST]);
    await expectNoCharge(value);
  });

  test("minutes with shared video also count the video uplift", async () => {
    const app = appFor(unbilledSettings);
    const value = await memberFixture({ minutes: 100 });
    const call = await startCall(app, value, VIDEO_MODEL);
    const base = Date.now();
    await renew(value, call, [
      { now: base + 25_000, videoActive: false },
      { now: base + 50_000, videoActive: false },
      { now: base + 70_000, videoActive: true },
    ]);
    // Counted while the video is still on, then again after it ended.
    await Promise.all([settle(value, call, base + 71_000), settle(value, call, base + 72_000)]);
    expect((await used(value)).workspace).toBe(2 * LIST + VIDEO_UPLIFT);
    await renew(value, call, [
      { now: base + 95_000, videoActive: false },
      { now: base + 120_000, videoActive: false },
      { now: base + 145_000, videoActive: false },
    ]);
    await Promise.all([settle(value, call, base + 145_000), settle(value, call, base + 145_000)]);
    expect(await used(value)).toEqual({
      workspace: 3 * LIST + VIDEO_UPLIFT,
      member: 3 * LIST + VIDEO_UPLIFT,
    });
    await expectNoCharge(value);
  });

  test.each([
    ["workspace", { minutes: 1 }],
    ["member", { minutes: 100, memberMinutes: 1 }],
  ] as const)(
    "a used-up %s allowance stops the call and refuses a new connection and a new call",
    async (scope, allowance) => {
      const app = appFor(unbilledSettings);
      const value = await memberFixture(allowance);
      const call = await startCall(app, value);
      const [before] = await shared.admin`select lease_expires_at, version, connection_epoch
        from session_realtime_modes where id = ${call.mode.id}::uuid`;
      expect((await heartbeat(app, value, call)).stop).toMatchObject({
        code: "allowance_exhausted",
        scope,
        resetsAt: expect.any(String),
      });
      const [after] = await shared.admin`select lease_expires_at from session_realtime_modes
        where id = ${call.mode.id}::uuid`;
      expect(after!.lease_expires_at).toEqual(before!.lease_expires_at);

      const calls = providerCalls;
      call.mode.version = Number(before!.version);
      call.mode.connectionEpoch = Number(before!.connection_epoch);
      const reconnect = await connect(app, value, call, true);
      expect(reconnect.status).toBe(402);
      expect(await reconnect.json()).toMatchObject({ code: "allowance_exhausted", scope });
      const again = await begin(app, value, AZURE_MODEL);
      expect(again.response.status).toBe(402);
      expect(await again.response.json()).toMatchObject({ code: "allowance_exhausted", scope });
      expect(providerCalls).toBe(calls);
      await expectNoCharge(value);
    },
  );

  test("an allowance that ignores unbilled usage, or none, counts and refuses nothing", async () => {
    const app = appFor(unbilledSettings);
    for (const allowance of [{ minutes: 0, unbilledUsage: "ignore" as const }, undefined]) {
      const value = await memberFixture(allowance);
      const call = await startCall(app, value);
      const base = Date.now();
      await renew(value, call, every25s(base, 3));
      expect(await settle(value, call, base + 75_000)).toEqual({ debitedMicros: 0, stop: null });
      expect((await used(value)).workspace).toBe(0);
      await expectNoCharge(value);
    }
  });

  test("a Personal workspace follows its organization's rule", async () => {
    const app = appFor(unbilledSettings);
    const base = await memberFixture();
    await shared.admin`insert into workspace_inference_controls(account_id, workspace_id)
      values (${base.accountId}, ${base.personalWorkspaceId})`;
    const workspaceId = base.personalWorkspaceId;
    const session = await createSession(client.db, {
      accountId: base.accountId,
      workspaceId,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
      accountId: base.accountId,
      workspaceId,
      subjectId: base.subjectId,
      principalKind: "human_session",
      permissions: ["sessions:read", "sessions:control", "workspace:read"],
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    });
    const value = {
      ...base,
      workspaceId,
      sessionId: session.id,
      base: `http://x/v1/workspaces/${workspaceId}/sessions/${session.id}/realtime`,
      headers: { ...base.headers, authorization: `Bearer ${token}` },
    };
    const organization = (input: {
      personalWorkspaceMonthlyCredits?: number;
      personalWorkspaceUnbilledUsage?: "list_price";
    }) =>
      updateOrganizationPrivacyPreferences(client.db, {
        organizationId: base.accountId,
        actorSubjectId: base.subjectId,
        ...input,
      });
    await organization({ personalWorkspaceMonthlyCredits: 2 * LIST });
    const call = await startCall(app, value);
    await shared.admin`select maintain_usage_allowances(1000, 1000)`;
    expect((await used(value)).workspace).toBe(0);

    await organization({ personalWorkspaceUnbilledUsage: "list_price" });
    const start = Date.now();
    await renew(value, call, every25s(start, 5));
    expect((await settle(value, call, start + 125_000)).stop?.code).toBe("allowance_exhausted");
    expect((await used(value)).workspace).toBe(2 * LIST);
    await expectNoCharge(value);
  });

  test("a call already running when counting begins counts each of its minutes once", async () => {
    const app = appFor(unbilledSettings);
    const value = await memberFixture({ minutes: 100 });
    // The previous release settled nothing for this call: no stored price.
    const previous = appFor(testSettings({ ...unbilledSettings, azureLivePricingJson: undefined }));
    const call = await startCall(previous, value);
    const base = Date.now();
    await renew(value, call, every25s(base, 5));
    expect(await storedCosts(call)).toEqual([null]);
    expect((await used(value)).workspace).toBe(0);
    await Promise.all([settle(value, call, base + 125_000), settle(value, call, base + 125_000)]);
    expect(await used(value)).toEqual({ workspace: 3 * LIST, member: 3 * LIST });
    expect((await heartbeat(app, value, call)).stop).toBeUndefined();
    expect(await used(value)).toEqual({ workspace: 3 * LIST, member: 3 * LIST });
  });

  test("a voice without a price is offered, and never counted, refused or stopped", async () => {
    const unpriced = testSettings({ ...unbilledSettings, azureLivePricingJson: undefined });
    const app = appFor(unpriced);
    const value = await memberFixture({ minutes: 0 });
    const call = await startCall(app, value);
    expect((await heartbeat(app, value, call)).stop).toBeUndefined();
    expect(await storedCosts(call)).toEqual([null]);
    expect((await used(value)).workspace).toBe(0);
    // The same workspace may not start a priced voice.
    expect((await begin(appFor(unbilledSettings), value, AZURE_MODEL)).response.status).toBe(402);
  });

  describe("a replacement never makes a call dearer", () => {
    const SECOND = 1_000;
    type Replacement = { connectionId: string; operationId: string; connectionEpoch: number };

    /** A call whose first connection was claimed at `start`, on the test's own clock. */
    async function timedCall(value: Value, settings: Settings) {
      const app = appFor(settings);
      const call = await startCall(app, value);
      // As every current client connects: a staged connection can be replaced in use.
      const [row] = await shared.admin`update session_realtime_connections
        set promotion_mode = 'staged' where realtime_id = ${call.mode.id}::uuid
        returning created_at`;
      const start = new Date(row!.created_at as string).getTime();
      let beat = start;
      const owner = {
        workspaceId: value.workspaceId,
        sessionId: value.sessionId,
        realtimeId: call.mode.id,
        ownerSubjectId: value.subjectId,
        browserInstanceId: call.proof.browserInstanceId,
        ownerKey: call.proof.ownerKey,
      };
      /** Heartbeats up to this second of the call. */
      const until = async (seconds: number) => {
        const end = start + seconds * SECOND;
        const beats: { now: number }[] = [];
        while (beat < end) beats.push({ now: (beat = Math.min(beat + 20 * SECOND, end)) });
        await renew(value, call, beats);
        return new Date(end);
      };
      const claim = async (seconds: number): Promise<Replacement> => {
        const now = await until(seconds);
        const operationId = crypto.randomUUID();
        return await withWorkspaceSessionActivityRls(client.db, value.workspaceId, async (db) => {
          const { connection } = await claimSessionRealtimeConnectionInTransaction(db, {
            ...owner,
            operationId,
            expectedVersion: call.mode.version,
            expectedConnectionEpoch: call.mode.connectionEpoch,
            rotate: true,
            promotionMode: "staged",
            now,
          });
          await completeSessionRealtimeConnectionInTransaction(db, {
            ...owner,
            connectionId: connection.id,
            operationId,
            connectionEpoch: connection.connectionEpoch,
            sdpAnswer: "v=0\r\na=answer:replacement\r\n",
            now,
          });
          return {
            connectionId: connection.id,
            operationId,
            connectionEpoch: connection.connectionEpoch,
          };
        });
      };
      const activate = async (replacement: Replacement, seconds: number) => {
        const now = await until(seconds);
        const { mode } = await withWorkspaceSessionActivityRls(client.db, value.workspaceId, (db) =>
          activateSessionRealtimeConnectionInTransaction(db, {
            ...owner,
            ...replacement,
            expectedVersion: call.mode.version,
            expectedConnectionEpoch: call.mode.connectionEpoch,
            now,
          }),
        );
        call.mode = mode;
      };
      const settleAt = async (seconds: number) =>
        await settle(value, call, (await until(seconds)).getTime(), settings);
      const release = (replacement: Replacement, ownerKey = owner.ownerKey) =>
        app.request(
          `${value.base}/${call.mode.id}/connections/${replacement.connectionId}/release`,
          {
            method: "POST",
            headers: value.headers,
            body: JSON.stringify({
              operationId: replacement.operationId,
              browserInstanceId: owner.browserInstanceId,
              ownerKey,
            }),
          },
        );
      const providerCosts = async () =>
        (
          await shared.admin`select provider_cost_usd_micros as cost
            from session_realtime_connections where realtime_id = ${call.mode.id}::uuid
            order by connection_epoch`
        ).map((connection) => Number(connection.cost));
      return { call, start, claim, activate, settleAt, release, providerCosts };
    }

    test("credits: dropped replacements cost nothing, and the provider's bill is kept in full", async () => {
      const value = await memberFixture();
      await applyCreditLedgerEntry(client.db, {
        accountId: value.accountId,
        amountMicros: 100 * MINUTE,
        type: "grant",
        idempotencyKey: `grant:${value.accountId}`,
      });
      const timed = await timedCall(value, pricedSettings);
      await timed.settleAt(65);
      expect(await costEvents(value)).toHaveLength(2);
      // One is dropped at once each time the next is claimed; the last stays open.
      for (const second of [70, 90, 110, 130]) {
        await timed.claim(second);
        await timed.settleAt(second + 1);
      }
      await Promise.all([timed.settleAt(170), timed.settleAt(170)]);
      expect(await costEvents(value)).toHaveLength(3);
      expect((await getBillingBalance(client.db, value.accountId)).balanceMicros).toBe(97 * MINUTE);
      expect(await timed.providerCosts()).toEqual([3 * LIST, LIST, LIST, LIST, LIST]);
      expect(await storedCosts(timed.call)).toEqual([null, null, null, null, null]);
    });

    test("credits: a switch in the middle of a minute starts no extra minute", async () => {
      const value = await memberFixture();
      await applyCreditLedgerEntry(client.db, {
        accountId: value.accountId,
        amountMicros: 100 * MINUTE,
        type: "grant",
        idempotencyKey: `grant:${value.accountId}`,
      });
      const timed = await timedCall(value, pricedSettings);
      const replacement = await timed.claim(80);
      await timed.settleAt(85);
      await timed.activate(replacement, 90);
      await timed.settleAt(119);
      expect(await costEvents(value)).toHaveLength(2);
      // The new connection carries on from the minute the old one started.
      await timed.settleAt(121);
      await timed.settleAt(185);
      const events = await costEvents(value);
      expect(events.map((event) => event.quantity)).toEqual([MINUTE, MINUTE, MINUTE, MINUTE]);
      expect(
        events
          .map((event) => new Date(event.occurredAt).getTime() - timed.start)
          .sort((a, b) => a - b),
      ).toEqual([0, 60, 120, 180].map((second) => second * SECOND));
      expect(await timed.providerCosts()).toEqual([2 * LIST, 2 * LIST]);
    });

    test("credits: sessions that die one after another cost no more than the time that passes", async () => {
      const value = await memberFixture();
      await applyCreditLedgerEntry(client.db, {
        accountId: value.accountId,
        amountMicros: 100 * MINUTE,
        type: "grant",
        idempotencyKey: `grant:${value.accountId}`,
      });
      const timed = await timedCall(value, pricedSettings);
      // The server hears nothing of a death: the connection stays open until its
      // successor is activated, so the two overlap.
      for (const second of [11, 32, 63, 104, 145]) {
        const next = await timed.claim(second);
        await timed.settleAt(second);
        await timed.activate(next, second + 1);
        await timed.settleAt(second + 1);
      }
      await timed.settleAt(179);
      const events = await costEvents(value);
      expect(
        events
          .map((event) => new Date(event.occurredAt).getTime() - timed.start)
          .sort((a, b) => a - b),
      ).toEqual([0, 60, 120].map((second) => second * SECOND));
      expect((await timed.providerCosts()).length).toBe(6);
    });

    test("allowances: a dropped replacement and a switch count nothing extra", async () => {
      const value = await memberFixture({ minutes: 100 });
      const timed = await timedCall(value, unbilledSettings);
      await timed.claim(70);
      await timed.settleAt(80);
      await timed.activate(await timed.claim(95), 100);
      await timed.settleAt(170);
      expect(await used(value)).toEqual({ workspace: 3 * LIST, member: 3 * LIST });
      expect(await storedCosts(timed.call)).toEqual([2 * LIST, null, LIST]);
      expect(await timed.providerCosts()).toEqual([2 * LIST, LIST, 2 * LIST]);
      await expectNoCharge(value);
    });

    test.each([
      { lastSeen: 40, claimed: 50, minutes: 1 },
      // A new minute started in between, and was already settled.
      { lastSeen: 59, claimed: 61, minutes: 2 },
    ])(
      "a call that ends by an expired lease right after a replacement was claimed: %o",
      async ({ lastSeen, claimed, minutes }) => {
        const value = await memberFixture({ minutes: 100 });
        const timed = await timedCall(value, unbilledSettings);
        await timed.claim(claimed);
        await timed.settleAt(claimed);
        // No more heartbeats: the call is observed only until its last one.
        await shared.admin`update session_realtime_modes
        set state = 'ended', end_reason = 'lease_expired', ended_at = ${new Date(timed.start + 90 * SECOND)},
          last_heartbeat_at = ${new Date(timed.start + lastSeen * SECOND)}
        where id = ${timed.call.mode.id}::uuid`;
        await shared.admin`update session_realtime_connections
        set state = 'closed', closed_at = ${new Date(timed.start + 90 * SECOND)}
        where realtime_id = ${timed.call.mode.id}::uuid`;
        await settle(value, timed.call, timed.start + 600 * SECOND);
        expect(await used(value)).toEqual({
          workspace: minutes * LIST,
          member: minutes * LIST,
        });
      },
    );

    test("only the owner can release a replacement, and never the connection in use", async () => {
      const value = await memberFixture({ minutes: 100 });
      const timed = await timedCall(value, unbilledSettings);
      const replacement = await timed.claim(10);
      const states = async () =>
        (
          await shared.admin`select state from session_realtime_connections
            where realtime_id = ${timed.call.mode.id}::uuid order by connection_epoch`
        ).map((row) => row.state);
      await expect(
        timed.release(replacement, "another-owner-key-that-is-long-enough-to-be-valid"),
      ).rejects.toMatchObject({ details: { reason: "realtime_owner_mismatch" } });
      expect(await states()).toEqual(["active", "ready"]);
      expect((await timed.release(replacement)).status).toBe(200);
      expect(await states()).toEqual(["active", "closed"]);
      expect(await (await timed.release(replacement)).json()).toMatchObject({ replay: true });
      const next = await timed.claim(20);
      await timed.activate(next, 25);
      await expect(timed.release(next)).rejects.toThrow("Only an unused replacement");
      expect(await states()).toEqual(["closed", "closed", "active"]);
    });
  });

  test("with credit billing on, minutes are charged and never counted as unbilled", async () => {
    const app = appFor(pricedSettings);
    const value = await memberFixture({ minutes: 100 });
    await applyCreditLedgerEntry(client.db, {
      accountId: value.accountId,
      amountMicros: 10 * MINUTE,
      type: "grant",
      idempotencyKey: `grant:${value.accountId}`,
    });
    const call = await startCall(app, value);
    const base = Date.now();
    await renew(value, call, every25s(base, 3));
    expect((await settle(value, call, base + 75_000, pricedSettings)).debitedMicros).toBe(MINUTE);
    expect(await used(value)).toEqual({ workspace: 2 * MINUTE, member: 2 * MINUTE });
    expect(await costEvents(value)).toHaveLength(2);
    expect(await storedCosts(call)).toEqual([null]);
  });

  test("a call whose lease ran out is billed to its last heartbeat, not to the end of the lease", async () => {
    const app = appFor(pricedSettings);
    const value = await memberFixture({ minutes: 100 });
    await applyCreditLedgerEntry(client.db, {
      accountId: value.accountId,
      amountMicros: 10 * MINUTE,
      type: "grant",
      idempotencyKey: `grant:${value.accountId}`,
    });
    const call = await startCall(app, value);
    const base = Date.now();
    // Last seen in the first minute; its lease ends in the second.
    await renew(value, call, [{ now: base + 25_000 }, { now: base + 40_000 }]);
    expect((await settle(value, call, base + 75_000, pricedSettings)).debitedMicros).toBe(0);
    expect(await used(value)).toEqual({ workspace: MINUTE, member: MINUTE });
    expect(await costEvents(value)).toHaveLength(1);
  });
});
