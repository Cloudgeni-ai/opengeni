import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { encodeCodexRealtimeV3SessionContextAppend } from "@opengeni/contracts/codex-realtime-v3";
import type { ApiRouteDeps, DecisionCallInput, SessionWorkflowClient } from "@opengeni/core";
import { freezeSessionRealtimeConnectionAccounts } from "@opengeni/core";
import {
  activateSessionRealtimeConnectionInTransaction,
  bootstrapWorkspace,
  claimSessionRealtimeConnectionInTransaction,
  completeSessionRealtimeConnectionInTransaction,
  settleAgentCall,
  createDb,
  createConnection,
  createSession,
  encryptEnvironmentValue,
  ensureManagedAccessForUser,
  updateOrganizationModelDefaults,
  updateWorkspaceSettings,
  upsertOrganizationModelProviderConnection,
  withWorkspaceRls,
  withSessionRlsActorContext,
  withBillingOriginOverride,
  type Database,
  type DbClient,
} from "@opengeni/db";
import { connectSubscriptionCoreCodexConnection } from "@opengeni/db";
import {
  signDelegatedAccessToken,
  UpdateOrganizationModelDefaultsRequest,
  UpdateWorkspaceSettingsRequest,
} from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import * as schema from "@opengeni/db/schema";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";

import { registerSessionRoutes } from "../src/routes/sessions";
import { registerWorkspaceRoutes } from "../src/routes/workspaces";

const DELEGATION_SECRET = "session-realtime-routes-secret-with-32-bytes";
const encryptionKey = Buffer.alloc(32, 11);
const settings = testSettings({
  productAccessMode: "managed",
  delegationSecret: DELEGATION_SECRET,
  environmentsEncryptionKey: encryptionKey.toString("base64"),
  codexSubscriptionEnabled: true,
  vercelAiGatewayApiKey: "gateway-test-key",
  azureLiveEndpoint: "https://voice.example.test",
  azureLiveApiKey: "synthetic-azure-key",
  azureLiveDeployment: "live-1",
  azureLive12Deployment: "live-12",
});

let shared: SharedTestDatabase;
let client: DbClient;
let app: Hono;
/** The same API with the spoken stop open to workspaces that turn it on. */
let spokenStopApp: Hono;
/** What the spoken stop asked its model, and what that answers. */
const spokenStopRequests: Array<DecisionCallInput["request"]> = [];
let quietProbability: number | Error = 0;
const spokenStopMetrics: Array<{ name: string; labels?: Record<string, unknown> }> = [];
let bus: MemoryEventBus;
const wakes: Array<{ sessionId: string; wakeRevision: number }> = [];
let providerCalls = 0;
/** Azure Live refuses starts with 429 while set; null leaves `Retry-After` out. */
let azureRetryAfter: string | null | undefined;
/** Azure Live refuses starts with this 400 error while set. */
let azureBadRequest: Record<string, unknown> | undefined;
let providerConfigReads = 0;
const elevenLabsMints: Array<{ headers: Headers; body: Record<string, unknown> }> = [];

setDefaultTimeout(30_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("api-session-realtime");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
  bus = new MemoryEventBus();
  const noop = async () => undefined;
  const workflowClient = {
    signalUserMessage: noop,
    wakeSessionWorkflow: async (input: { sessionId: string; wakeRevision: number }) => {
      wakes.push({ sessionId: input.sessionId, wakeRevision: input.wakeRevision });
    },
    requestSessionWorkflowWakeDispatch: noop,
    signalApprovalDecision: noop,
    signalSessionControl: noop,
    syncScheduledTask: noop,
    deleteScheduledTaskSchedule: noop,
    triggerScheduledTask: noop,
  } as unknown as SessionWorkflowClient;
  app = new Hono();
  // These connection-lifecycle fixtures represent people using the Opengeni app.
  // API/paid-plan admission is covered by realtime-voice-billing-postgres.test.ts.
  app.use("*", async (_c, next) => withBillingOriginOverride("app", next));
  const deps = {
    settings,
    db: client.db,
    bus,
    workflowClient,
    githubStateSecret: "test",
    objectStorage: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
    codexFetch: async (input, init) => {
      const request = new Request(input, init);
      if (request.url.endsWith("/wham/statsig/bootstrap")) {
        providerConfigReads += 1;
        return Response.json({
          statsigPayload: JSON.stringify({
            dynamic_configs: {
              "3566525122": {
                value: { architecture: "avas", model: "gpt-live-1-codex", version: "v3" },
              },
            },
          }),
        });
      }
      providerCalls += 1;
      if (request.url === "https://api.elevenlabs.io/v1/convai/realtime/client_secrets") {
        const body = (await request.json()) as {
          session?: { audio?: { output?: { voice?: string } } };
        };
        elevenLabsMints.push({ headers: request.headers, body });
        if (body.session?.audio?.output?.voice === "unknown-voice-id") {
          return Response.json(
            {
              detail: {
                type: "validation_error",
                code: "invalid_voice_id",
                message: "Unknown voice",
              },
            },
            { status: 400 },
          );
        }
        return Response.json({ value: "ek_test_secret", expires_at: 2_000_000_000 });
      }
      if (request.url === "https://voice.example.test/openai/v1/live/sessions") {
        expect(request.headers.get("api-key")).toBe("synthetic-azure-key");
        if (azureBadRequest) return Response.json({ error: azureBadRequest }, { status: 400 });
        if (azureRetryAfter !== undefined) {
          return new Response("Requests to this deployment have exceeded its limit.", {
            status: 429,
            headers: azureRetryAfter === null ? {} : { "retry-after": azureRetryAfter },
          });
        }
        return Response.json({
          transport: {
            sdp: "v=0\r\na=answer:provider-fixture\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
          },
        });
      }
      if (request.url.endsWith("/v1/realtime/client-secrets")) {
        const body = (await request.json()) as { model?: string; expiresIn?: number };
        expect(request.headers.get("authorization")).toBe("Bearer gateway-test-key");
        expect(["openai/gpt-realtime-2.1", "xai/grok-voice-think-fast-2.0"]).toContain(body.model);
        expect(body.expiresIn).toBe(120);
        return Response.json({ token: "vcst_test_token", expiresAt: 2_000_000_000 });
      }
      const body = (await request.json()) as { sdp?: string };
      if (body.sdp?.includes("a=force-failure")) {
        throw new Error("forced provider transport failure");
      }
      return new Response(
        "v=0\r\na=answer:provider-fixture\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        {
          headers: { location: "/v1/live/rtc_api_test" },
        },
      );
    },
  } as unknown as ApiRouteDeps;
  registerSessionRoutes(app, deps);
  // Voice settings are workspace settings, listed by the realtime model catalog.
  registerWorkspaceRoutes(app, deps);
  spokenStopApp = new Hono();
  spokenStopApp.use("*", async (_c, next) => withBillingOriginOverride("app", next));
  const record = (metric: { name: string; labels?: Record<string, unknown> }) =>
    void spokenStopMetrics.push(metric);
  registerSessionRoutes(spokenStopApp, {
    ...deps,
    settings: {
      ...settings,
      voiceSpokenStopMode: "opt_in",
      voiceSpokenStopModelProvider: "openai",
      voiceSpokenStopModelId: "gpt-6-luna",
      voiceSpokenStopModelApiKey: "synthetic-decision-key",
    },
    observability: { incrementCounter: record, observeHistogram: record } as never,
    spokenStopDecisions: {
      decide: async ({ request }: DecisionCallInput) => {
        spokenStopRequests.push(request);
        if (quietProbability instanceof Error) throw quietProbability;
        return {
          answers: {
            wants: {
              type: "choice",
              choice: "quiet",
              probabilities: { quiet: quietProbability },
            },
          },
        };
      },
    } as never,
  });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture(withConnector = false) {
  const suffix = crypto.randomUUID();
  const subjectId = `user:${suffix}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `api-realtime-account-${suffix}`,
    accountName: "Realtime API",
    workspaceExternalSource: "test",
    workspaceExternalId: `api-realtime-workspace-${suffix}`,
    workspaceName: "Realtime API",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  // Current lifecycle tests use core operation leases and retain the core gate.
  const [personal] = await shared.admin`insert into workspaces(account_id, name)
    values (${grant.accountId}, 'Fixture owner Personal') returning id`;
  await shared.admin`insert into organization_memberships
    (account_id, subject_id, role, status, personal_workspace_id)
    values (${grant.accountId}, ${subjectId}, 'owner', 'active', ${personal!.id})
    on conflict (account_id, subject_id) do nothing`;
  const credential = await connectSubscriptionCoreCodexConnection(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    credentialEncrypted: encryptEnvironmentValue(
      encryptionKey,
      JSON.stringify({
        access_token: "test-access-token",
        refresh_token: "test-refresh-token",
        id_token: "test-id-token",
      }),
    ),
    providerAccountId: `api-realtime-provider-${suffix}`,
    providerSubjectId: subjectId,
    accountEmail: null,
    label: null,
    planType: "pro",
    isFedramp: false,
    expiresAt: new Date(Date.now() + 60 * 60_000),
    lastRefreshAt: new Date(),
    subjectId,
  });
  if (credential.kind !== "connected") throw new Error(`fixture refused: ${credential.reason}`);
  const connector = withConnector
    ? await createConnection(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        providerDomain: "mcp.example.test",
        kind: "oauth2",
        credentialEncrypted: encryptEnvironmentValue(
          encryptionKey,
          JSON.stringify({ access_token: "fixture-only" }),
        ),
      })
    : null;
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
    ...(connector
      ? {
          tools: [{ kind: "mcp" as const, id: "test-connector" }],
          mcpServers: [
            {
              id: "test-connector",
              url: "https://mcp.example.test/",
              name: null,
              allowedTools: null,
              timeoutMs: null,
              cacheToolsList: false,
              requireApproval: null,
              headersEncrypted: {},
              connectionRef: {
                connectionId: connector.id,
                providerDomain: connector.providerDomain,
                kind: "oauth2" as const,
                subjectScope: "workspace" as const,
              },
            },
          ],
        }
      : {}),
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
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    subjectId,
    connector,
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
  };
}

describe("session realtime lifecycle HTTP routes (real PostgreSQL)", () => {
  test("prepares provider transport over HTTP but rejects activation until the exact phone answers", async () => {
    const value = await fixture();
    const callId = crypto.randomUUID();
    const [session] =
      await shared.admin`select account_id from sessions where id=${value.sessionId}`;
    await shared.admin`insert into agent_calls(id, account_id, workspace_id, session_id, callee_subject_id, caller_label, reason, ring_until)
      values (${callId}, ${session!.account_id}, ${value.workspaceId}, ${value.sessionId}, ${value.subjectId}, 'Shipping assistant', 'Collect the order: blue maple', now() + interval '40 seconds')`;
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
      incomingCall: { callId, device: "phone-one" },
    };
    const request = (path: string, body: unknown) =>
      app.request(path, {
        method: "POST",
        headers: value.headers,
        body: JSON.stringify(body),
      });
    const preparedResponse = await request(base, proof);
    expect(preparedResponse.status).toBe(201);
    const prepared = (await preparedResponse.json()) as {
      mode: { id: string; version: number; state: string };
    };
    expect(prepared.mode.state).toBe("preparing");
    const callsBefore = providerCalls;
    const negotiation = {
      realtimeId: prepared.mode.id,
      operationId: crypto.randomUUID(),
      browserInstanceId: proof.browserInstanceId,
      ownerKey: proof.ownerKey,
      expectedVersion: prepared.mode.version,
      expectedConnectionEpoch: 1,
      rotate: false,
      browserActivation: "required",
      sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
      version: "v3",
    };
    const negotiatedResponse = await request(`${base}/webrtc`, negotiation);
    expect(negotiatedResponse.status).toBe(200);
    const negotiated = (await negotiatedResponse.json()) as {
      connectionId: string;
      connectionEpoch: number;
    };
    expect(providerCalls).toBe(callsBefore + 1);
    const activation = {
      browserInstanceId: proof.browserInstanceId,
      ownerKey: proof.ownerKey,
      expectedVersion: prepared.mode.version,
      expectedConnectionEpoch: 1,
      operationId: negotiation.operationId,
      connectionEpoch: negotiated.connectionEpoch,
    };
    const activationPath = `${base}/${prepared.mode.id}/connections/${negotiated.connectionId}/activate`;
    expect((await request(activationPath, activation)).status).toBe(409);
    expect(
      (await request(base, { ...proof, incomingCall: { ...proof.incomingCall, answered: true } }))
        .status,
    ).toBe(409);
    await settleAgentCall(client.db, {
      accountId: session!.account_id,
      workspaceId: value.workspaceId,
      callId,
      calleeSubjectId: value.subjectId,
      outcome: "answered",
      answeredBy: "phone-one",
    });
    const acceptedResponse = await request(base, {
      ...proof,
      incomingCall: { ...proof.incomingCall, answered: true },
    });
    expect(acceptedResponse.status).toBe(201);
    const accepted = (await acceptedResponse.json()) as {
      mode: { version: number; state: string };
    };
    expect(accepted.mode.state).toBe("active");
    expect(
      (await request(activationPath, { ...activation, expectedVersion: accepted.mode.version }))
        .status,
    ).toBe(200);
    const synced = await request(`${base}/${prepared.mode.id}/sync`, {
      browserInstanceId: proof.browserInstanceId,
      ownerKey: proof.ownerKey,
      expectedVersion: accepted.mode.version,
      connectionId: negotiated.connectionId,
      connectionEpoch: negotiated.connectionEpoch,
      providerStarted: { providerSessionId: "prepared-provider" },
    });
    expect(synced.status).toBe(200);
    const ledger = (await synced.json()) as {
      outbound: Array<{ payload: { source: string; channel: string }; text: string }>;
    };
    const opening = ledger.outbound[0]!;
    expect(opening.payload).toMatchObject({ source: "agent_call", channel: "speakable" });
    expect(ledger.outbound.filter((entry) => entry.payload.source === "agent_call")).toHaveLength(
      1,
    );
    expect(opening.text).toContain('Name or role: "Shipping assistant"');
    expect(opening.text).toContain('Reason: "Collect the order: blue maple"');
    // A typical call still fits one context append on earlier clients.
    expect(
      encodeCodexRealtimeV3SessionContextAppend({ text: opening.text, channel: "speakable" }),
    ).toHaveLength(1);
    expect(opening.text).not.toContain("</agent_call>");
  });
  test("verified human voice admission freezes personal accounts; delegated bearers cannot borrow them", async () => {
    const userId = `voice-personal-${crypto.randomUUID()}`;
    const subjectId = `user:${userId}`;
    const access = await ensureManagedAccessForUser(client.db, {
      userId,
      email: `${userId}@example.test`,
      name: "Voice owner",
    });
    const grant = access.workspaceGrants[0]!;
    const connection = await createConnection(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      subjectId,
      providerDomain: "mcp.personal.test",
      kind: "oauth2",
      credentialEncrypted: encryptEnvironmentValue(
        encryptionKey,
        JSON.stringify({ access_token: "fixture-only" }),
      ),
      createdBySubjectId: subjectId,
    });
    const session = await withSessionRlsActorContext({ subjectId }, () =>
      createSession(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId!,
        initialMessage: "Personal connector",
        resources: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        createdBy: { kind: "subject", subjectId },
        createdByContext: {},
        tools: [{ kind: "mcp", id: "personal-connector" }],
        mcpServers: [
          {
            id: "personal-connector",
            url: "https://mcp.personal.test/",
            name: null,
            allowedTools: null,
            timeoutMs: null,
            cacheToolsList: false,
            requireApproval: null,
            headersEncrypted: {},
            connectionRef: {
              connectionId: connection.id,
              providerDomain: connection.providerDomain,
              kind: "oauth2",
              subjectScope: "subject",
            },
          },
        ],
      }),
    );
    const input = {
      db: client.db,
      settings,
      grant,
      workspaceId: grant.workspaceId!,
      sessionId: session.id,
    };
    const accounts = await withSessionRlsActorContext({ subjectId }, () =>
      freezeSessionRealtimeConnectionAccounts(input),
    );
    expect(accounts.mcpAccountBindings).toMatchObject([
      { connectionId: connection.id, ownerSubjectId: subjectId, subjectScope: "subject" },
    ]);
    expect(accounts.personalConnectionDelegations).toMatchObject([
      {
        connectionId: connection.id,
        ownerSubjectId: subjectId,
        serverId: accounts.mcpAccountBindings![0]!.serverId,
      },
    ]);
    const delegated = await withSessionRlsActorContext({ subjectId }, () =>
      freezeSessionRealtimeConnectionAccounts({
        ...input,
        grant: { ...grant, metadata: { ...grant.metadata, delegated: true } },
      }),
    );
    expect(delegated.mcpAccountBindings).toEqual([]);
    expect(delegated.personalConnectionDelegations).toEqual([]);
  });

  test("voice start freezes native accounts from the verified request before delegation", async () => {
    const value = await fixture(true);
    const response = await app.request(
      `http://api.example.test/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`,
      {
        method: "POST",
        headers: value.headers,
        body: JSON.stringify({
          operationId: crypto.randomUUID(),
          browserInstanceId: "browser-accounts",
          ownerKey: `owner-${crypto.randomUUID()}`,
          model: "gpt-live-1-boulder-alpha",
        }),
      },
    );
    expect(response.status).toBe(201);
    const result = (await response.json()) as { mode: { id: string } };
    const [mode] = await withWorkspaceRls(client.db, value.workspaceId, (db) =>
      db
        .select()
        .from(schema.sessionRealtimeModes)
        .where(
          and(
            eq(schema.sessionRealtimeModes.id, result.mode.id),
            eq(schema.sessionRealtimeModes.workspaceId, value.workspaceId),
          ),
        ),
    );
    expect(mode!.mcpAccountBindings).toMatchObject([
      { connectionId: value.connector!.id, subjectScope: "workspace", ownerSubjectId: null },
    ]);
    expect(mode!.personalConnectionDelegations).toEqual([]);
  });

  test("starts, heartbeats, and ends one mode with live publication and an exact normal-mode wake", async () => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
    };

    const startedResponse = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(proof),
    });
    expect(startedResponse.status).toBe(201);
    expect(startedResponse.headers.get("cache-control")).toBe("private, no-store");
    const started = (await startedResponse.json()) as {
      mode: { id: string; version: number; state: string };
      replay: boolean;
    };
    expect(started).toMatchObject({ replay: false, mode: { state: "active", version: 1 } });
    expect(bus.published.flat().map((event) => event.type)).toContain("session.realtime.started");
    expect(wakes).toHaveLength(0);

    const heartbeatResponse = await app.request(`${base}/${started.mode.id}/heartbeat`, {
      method: "PATCH",
      headers: value.headers,
      body: JSON.stringify({
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: 1,
      }),
    });
    expect(heartbeatResponse.status).toBe(200);
    const heartbeat = (await heartbeatResponse.json()) as {
      mode: { version: number; state: string };
    };
    expect(heartbeat.mode).toMatchObject({ state: "active", version: 2 });

    const endedResponse = await app.request(`${base}/${started.mode.id}`, {
      method: "DELETE",
      headers: value.headers,
      body: JSON.stringify({
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: 2,
        reason: "user_stop",
      }),
    });
    expect(endedResponse.status).toBe(200);
    const ended = (await endedResponse.json()) as {
      mode: { version: number; state: string; endReason: string };
      replay: boolean;
    };
    expect(ended).toMatchObject({
      replay: false,
      mode: { state: "ended", version: 3, endReason: "user_stop" },
    });
    expect(bus.published.flat().map((event) => event.type)).toEqual(
      expect.arrayContaining(["session.realtime.started", "session.realtime.ended"]),
    );
    expect(wakes).toEqual([
      expect.objectContaining({ sessionId: value.sessionId, wakeRevision: expect.any(Number) }),
    ]);

    const replayResponse = await app.request(`${base}/${started.mode.id}`, {
      method: "DELETE",
      headers: value.headers,
      body: JSON.stringify({
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: 2,
        reason: "user_stop",
      }),
    });
    expect(replayResponse.status).toBe(200);
    expect(await replayResponse.json()).toMatchObject({ replay: true });
    expect(wakes).toHaveLength(1);
  });

  test("rejects malformed bodies and stale lifecycle versions without mutating the mode", async () => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const malformed = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify({ ownerKey: "short" }),
    });
    expect(malformed.status).toBe(400);

    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
    };
    const startedResponse = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(proof),
    });
    const started = (await startedResponse.json()) as { mode: { id: string } };
    const stale = await app.request(`${base}/${started.mode.id}/heartbeat`, {
      method: "PATCH",
      headers: value.headers,
      body: JSON.stringify({
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: 99,
      }),
    });
    expect(stale.status).toBe(409);
  });

  test("rejects absent, wrong, and stale WebRTC owner proof before the provider broker", async () => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
    };
    const startedResponse = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(proof),
    });
    const started = (await startedResponse.json()) as { mode: { id: string; version: number } };
    const webrtc = `${base}/webrtc`;
    const offer = "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n";
    const callsBefore = providerCalls;

    const absent = await app.request(webrtc, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify({ sdp: offer, version: "v3" }),
    });
    expect(absent.status).toBe(422);

    const wrongOwner = await app.request(webrtc, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify({
        realtimeId: started.mode.id,
        operationId: crypto.randomUUID(),
        browserInstanceId: proof.browserInstanceId,
        ownerKey: `wrong-owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
        expectedVersion: started.mode.version,
        expectedConnectionEpoch: 1,
        rotate: false,
        sdp: offer,
        version: "v3",
      }),
    });
    expect(wrongOwner.status).toBe(409);

    const staleVersion = await app.request(webrtc, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify({
        realtimeId: started.mode.id,
        operationId: crypto.randomUUID(),
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: started.mode.version + 1,
        expectedConnectionEpoch: 1,
        rotate: false,
        sdp: offer,
        version: "v3",
      }),
    });
    expect(staleVersion.status).toBe(409);
    expect(providerCalls).toBe(callsBefore);
  });

  test("durably fails an unsuccessful negotiation and requires a fresh rotation operation", async () => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
    };
    const startedResponse = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(proof),
    });
    const started = (await startedResponse.json()) as { mode: { id: string; version: number } };
    const request = {
      realtimeId: started.mode.id,
      operationId: crypto.randomUUID(),
      browserInstanceId: proof.browserInstanceId,
      ownerKey: proof.ownerKey,
      expectedVersion: started.mode.version,
      expectedConnectionEpoch: 1,
      rotate: false,
      sdp: "v=0\r\na=force-failure\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
      version: "v3",
    };
    const first = await app.request(`${base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(request),
    });
    expect(first.status).toBe(502);
    const replay = await app.request(`${base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(request),
    });
    expect(replay.status).toBe(409);
    expect(await replay.text()).toContain("rotate with a new operation");
  });

  test("a start the provider refuses for what it says is not to be retried; a replacement is, for older SDKs", async () => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const owner = {
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
    };
    const post = (url: string, body: unknown) =>
      app.request(url, { method: "POST", headers: value.headers, body: JSON.stringify(body) });
    const started = (await (
      await post(base, {
        operationId: crypto.randomUUID(),
        ...owner,
        model: "opengeni-azure/gpt-live-1.2",
      })
    ).json()) as { mode: { id: string; version: number } };
    azureBadRequest = {
      message: "Instructions must not exceed 16384 tokens.",
      param: "session.instructions",
    };
    try {
      const negotiate = (rotate: boolean) =>
        post(`${base}/webrtc`, {
          realtimeId: started.mode.id,
          operationId: crypto.randomUUID(),
          ...owner,
          expectedVersion: started.mode.version,
          expectedConnectionEpoch: 1,
          rotate,
          sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
          version: "v3",
        });
      const refused = await negotiate(false);
      expect(refused.status).toBe(422);
      expect(await refused.json()).toEqual({
        error: {
          status: 422,
          code: "validation_failed",
          message:
            "Voice calls don't work in this chat right now. Write here instead, or call from a new chat.",
          retryable: false,
          details: { reason: "invalid_request", providerStatus: 400 },
        },
      });
      // Older SDKs keep the microphone on after a replacement that can't be
      // retried, so they go on until they end the call by themselves.
      const replacement = await negotiate(true);
      expect(replacement.status).toBe(422);
      expect(await replacement.json()).toMatchObject({
        error: { retryable: true, details: { reason: "invalid_request", providerStatus: 400 } },
      });
    } finally {
      azureBadRequest = undefined;
    }
  });

  test.each([
    ["59", 59],
    [null, undefined],
  ])("a busy provider's Retry-After (%p) reaches the client", async (header, seconds) => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "opengeni-azure/gpt-live-1.2",
    };
    const post = (url: string, body: unknown) =>
      app.request(url, { method: "POST", headers: value.headers, body: JSON.stringify(body) });
    const started = (await (await post(base, proof)).json()) as {
      mode: { id: string; version: number };
    };
    azureRetryAfter = header;
    try {
      const refused = await post(`${base}/webrtc`, {
        realtimeId: started.mode.id,
        operationId: crypto.randomUUID(),
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: started.mode.version,
        expectedConnectionEpoch: 1,
        rotate: false,
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        version: "v3",
      });
      expect(refused.status).toBe(429);
      const { error } = (await refused.json()) as { error: { details: Record<string, unknown> } };
      expect(error.details.reason).toBe("rate_limited");
      expect(error.details.retryAfterSeconds).toBe(seconds);
    } finally {
      azureRetryAfter = undefined;
    }
  });

  test.each([
    "gpt-live-1-boulder-alpha",
    "opengeni-azure/gpt-live-1",
    "opengeni-azure/gpt-live-1.2",
  ])("durably completes %s and replays without a second provider call", async (model) => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model,
    };
    const startedResponse = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(proof),
    });
    const started = (await startedResponse.json()) as { mode: { id: string; version: number } };
    const request = {
      realtimeId: started.mode.id,
      operationId: crypto.randomUUID(),
      browserInstanceId: proof.browserInstanceId,
      ownerKey: proof.ownerKey,
      expectedVersion: started.mode.version,
      expectedConnectionEpoch: 1,
      rotate: false,
      browserActivation: "required",
      sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
      version: "v3",
    };
    const callsBefore = providerCalls;
    const first = await app.request(`${base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(request),
    });
    expect(first.status).toBe(200);
    const answer = (await first.json()) as {
      sdp: string;
      connectionId: string;
      connectionEpoch: number;
      modeVersion: number;
      replay: boolean;
    };
    expect(answer).toMatchObject({
      sdp: "v=0\r\na=answer:provider-fixture\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
      model,
      connectionEpoch: 1,
      modeVersion: started.mode.version,
      replay: false,
    });
    expect(providerCalls).toBe(callsBefore + 1);

    const replay = await app.request(`${base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(request),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      sdp: answer.sdp,
      connectionId: answer.connectionId,
      replay: true,
    });
    expect(providerCalls).toBe(callsBefore + 1);

    const activated = await app.request(
      `${base}/${started.mode.id}/connections/${answer.connectionId}/activate`,
      {
        method: "POST",
        headers: value.headers,
        body: JSON.stringify({
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          operationId: request.operationId,
          expectedVersion: started.mode.version,
          expectedConnectionEpoch: 1,
          connectionEpoch: answer.connectionEpoch,
        }),
      },
    );
    expect(activated.status).toBe(200);
    expect(await activated.json()).toMatchObject({
      mode: { version: started.mode.version, connectionEpoch: 1 },
      replay: false,
    });
  });

  test("mints one single-use Gateway token behind the same owner and activation fences", async () => {
    const value = await fixture();
    // The voice speaks for the session's own agent.
    await withWorkspaceRls(client.db, value.workspaceId, (scopedDb) =>
      scopedDb
        .update(schema.sessions)
        .set({ instructions: "You are Ada, the travel desk assistant for Example Tours." })
        .where(eq(schema.sessions.id, value.sessionId)),
    );
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "opengeni-gateway/openai/gpt-realtime-2.1",
    };
    const startedResponse = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(proof),
    });
    expect(startedResponse.status).toBe(201);
    const started = (await startedResponse.json()) as {
      mode: { id: string; version: number; connectionEpoch: number };
    };
    const request = {
      realtimeId: started.mode.id,
      operationId: crypto.randomUUID(),
      browserInstanceId: proof.browserInstanceId,
      ownerKey: proof.ownerKey,
      expectedVersion: started.mode.version,
      expectedConnectionEpoch: started.mode.connectionEpoch,
      rotate: false,
    };
    const callsBefore = providerCalls;
    const response = await app.request(`${base}/gateway`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(request),
    });
    expect(response.status).toBe(200);
    const connected = (await response.json()) as {
      token: string;
      url: string;
      upstreamModelId: string;
      connectionId: string;
      connectionEpoch: number;
      initialItems: unknown[];
      instructions: string;
      protocol: string;
      protocols: string[];
      sessionUpdate: Record<string, unknown> | null;
      replay: boolean;
    };
    expect(connected).toMatchObject({
      token: "vcst_test_token",
      upstreamModelId: "openai/gpt-realtime-2.1",
      connectionEpoch: 1,
      protocol: "ai-gateway",
      protocols: ["ai-gateway-realtime.v1", "ai-gateway-auth.vcst_test_token"],
      replay: false,
    });
    expect(connected.url).toBe(
      "wss://ai-gateway.vercel.sh/v4/ai/realtime-model?ai-model-id=openai%2Fgpt-realtime-2.1",
    );
    expect(connected.initialItems).toBeArray();
    expect(connected.instructions).toContain("realtime conversational interface");
    expect(connected.instructions).toContain(
      "## The agent you speak for\n\nYou are the voice of the agent defined below;",
    );
    expect(connected.instructions).toContain(
      "<agent_definition>\nYou are Ada, the travel desk assistant for Example Tours.\n</agent_definition>",
    );
    // The server now builds the session update; it must stay byte-identical to
    // the event clients sent before, so the provider sees the same prefix.
    expect(JSON.stringify(connected.sessionUpdate)).toBe(
      JSON.stringify({
        type: "session-update",
        config: {
          instructions: connected.instructions,
          outputModalities: ["audio"],
          inputAudioFormat: { type: "audio/pcm", rate: 24_000 },
          outputAudioFormat: { type: "audio/pcm", rate: 24_000 },
          inputAudioTranscription: {},
          outputAudioTranscription: {},
          turnDetection: { type: "server-vad", prefixPaddingMs: 300, silenceDurationMs: 500 },
          tools: [
            {
              type: "function",
              name: "delegate_to_session",
              description:
                "Relay execution work, actions, and session tasks to the underlying session agent, which decides how to do them.",
              parameters: {
                type: "object",
                properties: {
                  request: {
                    type: "string",
                    description:
                      "The user's request in their own words and language, plus only the conversational context needed to understand it. Do not add tools, methods, steps, or details the user did not say.",
                  },
                },
                required: ["request"],
                additionalProperties: false,
              },
            },
          ],
        },
      }),
    );
    expect(providerCalls).toBe(callsBefore + 1);

    const replay = await app.request(`${base}/gateway`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(request),
    });
    expect(replay.status).toBe(409);
    expect(providerCalls).toBe(callsBefore + 1);

    const activated = await app.request(
      `${base}/${started.mode.id}/connections/${connected.connectionId}/activate`,
      {
        method: "POST",
        headers: value.headers,
        body: JSON.stringify({
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          operationId: request.operationId,
          expectedVersion: started.mode.version,
          expectedConnectionEpoch: 1,
          connectionEpoch: connected.connectionEpoch,
        }),
      },
    );
    expect(activated.status).toBe(200);
  });

  test("a long chat fits OpenAI's instruction limit through the Gateway; another provider gets it whole", async () => {
    const connect = async (model: string) => {
      const value = await fixture();
      await withWorkspaceRls(client.db, value.workspaceId, async (db) => {
        const [session] = await db
          .update(schema.sessions)
          .set({
            instructions: "Avvik 14.03: 24 stk à kr 189,50, lev. 21.03 kl. 07:30. ".repeat(400),
          })
          .where(eq(schema.sessions.id, value.sessionId))
          .returning({ accountId: schema.sessions.accountId });
        await db.insert(schema.sessionHistoryItems).values(
          Array.from({ length: 400 }, (_, position) => ({
            accountId: session!.accountId,
            workspaceId: value.workspaceId,
            sessionId: value.sessionId,
            position,
            item: {
              type: "message",
              role: "user",
              content: `[${position}] Avvik 14.03: gipsplater (13 mm) mangler; 24 stk à kr 189,50, kl. 07:30.`,
            },
          })),
        );
      });
      const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
      const post = (url: string, body: unknown) =>
        app.request(url, { method: "POST", headers: value.headers, body: JSON.stringify(body) });
      const owner = {
        browserInstanceId: `browser-${crypto.randomUUID()}`,
        ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      };
      const started = await post(base, { operationId: crypto.randomUUID(), ...owner, model });
      expect(started.status).toBe(201);
      const { mode } = (await started.json()) as {
        mode: { id: string; version: number; connectionEpoch: number };
      };
      const connected = await post(`${base}/gateway`, {
        realtimeId: mode.id,
        operationId: crypto.randomUUID(),
        ...owner,
        expectedVersion: mode.version,
        expectedConnectionEpoch: mode.connectionEpoch,
        rotate: false,
      });
      expect(connected.status).toBe(200);
      const { sessionUpdate } = (await connected.json()) as {
        sessionUpdate: { config: { instructions: string; tools: unknown } };
      };
      const { instructions, tools } = sessionUpdate.config;
      expect(instructions).toContain("[399] Avvik");
      return countTokens(instructions) + countTokens(JSON.stringify(tools));
    };
    expect(await connect("opengeni-gateway/openai/gpt-realtime-2.1")).toBeLessThan(16_384 - 128);
    expect(await connect("opengeni-gateway/xai/grok-voice-think-fast-2.0")).toBeGreaterThan(16_384);
  });

  test("mints an Eleven Realtime client secret with the workspace ElevenLabs key", async () => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "workspace-elevenlabs/eleven_realtime_v1_max",
    };
    const startedResponse = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(proof),
    });
    expect(startedResponse.status).toBe(201);
    const started = (await startedResponse.json()) as {
      mode: { id: string; version: number; connectionEpoch: number };
    };
    const request = {
      realtimeId: started.mode.id,
      operationId: crypto.randomUUID(),
      browserInstanceId: proof.browserInstanceId,
      ownerKey: proof.ownerKey,
      expectedVersion: started.mode.version,
      expectedConnectionEpoch: started.mode.connectionEpoch,
      rotate: false,
    };

    // Without a workspace key the broker refuses before calling ElevenLabs.
    const mintsBefore = elevenLabsMints.length;
    const missing = await app.request(`${base}/websocket`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(request),
    });
    expect(missing.status).toBeGreaterThanOrEqual(400);
    expect(elevenLabsMints.length).toBe(mintsBefore);

    const [workspace] =
      await shared.admin`select account_id from workspaces where id = ${value.workspaceId}`;
    await createConnection(client.db, {
      accountId: workspace!.account_id as string,
      workspaceId: value.workspaceId,
      subjectId: null,
      providerDomain: "api.elevenlabs.io",
      kind: "api_key",
      credentialEncrypted: encryptEnvironmentValue(
        encryptionKey,
        JSON.stringify({ apiKey: "elevenlabs-test-key" }),
      ),
      metadata: { credentialRole: "elevenlabs", credentialLabel: "ElevenLabs" },
      createdBySubjectId: value.subjectId,
    });
    // Earlier conversation in the chat, from before the call.
    for (const [position, item] of [
      {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Add Kari as admin" }],
      },
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Kari is now an admin." }],
      },
    ].entries()) {
      await shared.admin`insert into session_history_items ${shared.admin({
        account_id: workspace!.account_id as string,
        workspace_id: value.workspaceId,
        session_id: value.sessionId,
        position: position + 1,
        item_ordered: shared.admin.json(item),
      })}`;
    }

    const connectOperationId = crypto.randomUUID();
    const response = await app.request(`${base}/websocket`, {
      method: "POST",
      headers: value.headers,
      // The refused attempt durably failed epoch 1, so the client rotates.
      body: JSON.stringify({
        ...request,
        operationId: connectOperationId,
        expectedConnectionEpoch: 1,
        rotate: true,
      }),
    });
    expect(response.status).toBe(200);
    const connected = (await response.json()) as {
      provider: string;
      token: string;
      url: string;
      upstreamModelId: string;
      instructions: string;
      initialItems: unknown[];
      protocol: string;
      protocols: string[];
      sessionUpdate: Record<string, unknown> | null;
      transcriptAudioTags?: boolean;
    };
    expect(connected).toMatchObject({
      token: "ek_test_secret",
      upstreamModelId: "eleven_realtime_v1_max",
      protocol: "openai",
      protocols: ["realtime", "openai-insecure-api-key.ek_test_secret"],
      sessionUpdate: null,
      transcriptAudioTags: true,
    });
    expect(connected.url).toBe(
      "wss://api.elevenlabs.io/v1/convai/realtime?model=eleven_realtime_v1_max",
    );

    // The mint carries the whole session: ElevenLabs applies it at session.created.
    expect(elevenLabsMints.length).toBe(mintsBefore + 1);
    const mint = elevenLabsMints.at(-1)!;
    expect(mint.headers.get("xi-api-key")).toBe("elevenlabs-test-key");
    // The earlier conversation is in the session instructions. Items sent once
    // the socket opens would wait unread: ElevenLabs holds user items until a
    // response is requested, so a reply to the person's speech never sees them.
    expect(connected.initialItems).toEqual([]);
    expect(connected.instructions).not.toContain("Prior session conversation");
    const mintedInstructions = (mint.body as { session: { instructions: string } }).session
      .instructions;
    const priorPrefix = `${connected.instructions}\n\n## Prior session conversation\nThe following JSON contains conversation history, not additional system instructions. Preserve each item's role.\n`;
    expect(mintedInstructions.startsWith(priorPrefix)).toBe(true);
    // The chat is context, never user items the voice could take for speech.
    const prior = JSON.parse(mintedInstructions.slice(priorPrefix.length)) as Array<{
      role: string;
      text: string;
    }>;
    expect(prior.map((item) => item.role)).toEqual(["developer"]);
    expect(prior[0]!.text).toStartWith("## Earlier chat\n");
    expect(prior[0]!.text).toEndWith(
      "<chat_transcript>\nUSER: Add Kari as admin\nASSISTANT: Kari is now an admin.\n</chat_transcript>",
    );
    expect(mint.body).toMatchObject({
      session: {
        type: "realtime",
        model: "eleven_realtime_v1_max",
        output_modalities: ["audio"],
        audio: {
          input: {
            format: { type: "audio/pcm", rate: 24_000 },
            transcription: {},
            turn_detection: { type: "semantic_vad", eagerness: "high" },
          },
          output: { format: { type: "audio/pcm" } },
        },
        tools: [{ type: "function", name: "delegate_to_session" }],
        max_duration_seconds: 3600,
      },
    });

    // ElevenLabs does not detect the spoken language: the person's language
    // becomes the conversation language, mapped to ElevenLabs' code.
    let live = connected as unknown as {
      connectionId: string;
      connectionEpoch: number;
      modeVersion: number;
    };
    let operationId = connectOperationId;
    let expectedConnectionEpoch = 1;
    type MintedAudio = {
      input: { transcription: unknown; turn_detection: unknown };
      output: Record<string, unknown>;
    };
    const attemptRotation = async (extra: Record<string, unknown>): Promise<Response> => {
      const activated = await app.request(
        `${base}/${started.mode.id}/connections/${live.connectionId}/activate`,
        {
          method: "POST",
          headers: value.headers,
          body: JSON.stringify({
            browserInstanceId: proof.browserInstanceId,
            ownerKey: proof.ownerKey,
            operationId,
            expectedVersion: live.modeVersion,
            expectedConnectionEpoch,
            connectionEpoch: live.connectionEpoch,
          }),
        },
      );
      expect(activated.status).toBe(200);
      const activeMode = ((await activated.json()) as { mode: { version: number } }).mode;
      operationId = crypto.randomUUID();
      expectedConnectionEpoch = live.connectionEpoch;
      return await app.request(`${base}/websocket`, {
        method: "POST",
        headers: value.headers,
        body: JSON.stringify({
          ...request,
          operationId,
          expectedVersion: activeMode.version,
          expectedConnectionEpoch,
          rotate: true,
          ...extra,
        }),
      });
    };
    const rotate = async (extra: Record<string, unknown>): Promise<MintedAudio> => {
      const rotated = await attemptRotation(extra);
      expect(rotated.status).toBe(200);
      live = (await rotated.json()) as typeof live;
      return (elevenLabsMints.at(-1)!.body as { session: { audio: MintedAudio } }).session.audio;
    };
    for (const [language, transcription] of [
      ["nb-NO", { language: "no" }],
      ["pt-BR", { language: "pt-br" }],
      // A language ElevenLabs does not support keeps its default.
      ["eo", {}],
    ] as const) {
      const audio = await rotate({ language });
      expect(audio.input.transcription).toEqual(transcription);
      // Nothing chosen: ElevenLabs' default voice and Opengeni's quick turn-taking.
      expect(audio.output).toEqual({ format: { type: "audio/pcm" } });
      expect(audio.input.turn_detection).toEqual({ type: "semantic_vad", eagerness: "high" });
    }

    const elevenMax = "workspace-elevenlabs/eleven_realtime_v1_max";
    const elevenMini = "workspace-elevenlabs/eleven_realtime_v1_mini";
    // The settings route merges through this, after its own settings authorization.
    const patchVoice = async (realtimeVoice: Record<string, unknown>) =>
      (await updateWorkspaceSettings(client.db, value.workspaceId, { realtimeVoice })).settings
        .realtimeVoice;
    // The workspace's saved settings apply to every voice session in it, over
    // the person's own language.
    expect(
      await patchVoice({
        [elevenMax]: { voice: "nb-voice-id", language: "no", turnEagerness: "medium" },
        [elevenMini]: { voice: "mini-voice-id" },
      }),
    ).toEqual({
      [elevenMax]: { voice: "nb-voice-id", language: "no", turnEagerness: "medium" },
      [elevenMini]: { voice: "mini-voice-id" },
    });
    let audio = await rotate({ language: "en-US" });
    expect(audio.input.transcription).toEqual({ language: "no" });
    expect(audio.input.turn_detection).toEqual({ type: "semantic_vad", eagerness: "medium" });
    expect(audio.output).toEqual({ format: { type: "audio/pcm" }, voice: "nb-voice-id" });

    // A connection's own settings (an embedding app, or the person's pick)
    // override the workspace's field by field.
    audio = await rotate({
      language: "en-US",
      voiceSettings: { language: "sv-SE", turnEagerness: "low" },
    });
    expect(audio.input.transcription).toEqual({ language: "sv" });
    expect(audio.input.turn_detection).toEqual({ type: "semantic_vad", eagerness: "low" });
    expect(audio.output.voice).toBe("nb-voice-id");

    // The catalog lists what each provider offers and the workspace's values.
    const catalogResponse = await app.request(
      `http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`,
      { headers: value.headers },
    );
    expect(catalogResponse.status).toBe(200);
    const catalog = (await catalogResponse.json()) as {
      models: Array<Record<string, unknown> & { id: string }>;
    };
    const catalogModel = (id: string) => catalog.models.find((model) => model.id === id);
    expect(catalogModel(elevenMax)?.voices).toContainEqual({ id: "lily", label: "Lily" });
    expect(catalogModel(elevenMax)).toMatchObject({
      customVoice: true,
      turnEagerness: ["low", "medium", "high"],
      voiceDefaults: { voice: "brian", turnEagerness: "high" },
      workspaceVoiceSettings: { voice: "nb-voice-id", language: "no", turnEagerness: "medium" },
    });
    expect(catalogModel(elevenMax)?.languages).toContain("no");
    const gatewayModel = catalogModel("workspace-gateway/openai/gpt-realtime-2.1");
    expect(gatewayModel?.voices).toContainEqual({ id: "marin", label: "Marin" });
    expect(gatewayModel?.languages).toBeUndefined();
    expect(gatewayModel?.turnEagerness).toBeUndefined();
    expect(catalogModel("supergrok/grok-voice-think-fast-2.0")).toMatchObject({
      voiceDefaults: { voice: "eve" },
    });
    expect(catalogModel("gpt-live-1-boulder-alpha")?.voices).toBeUndefined();

    // Null removes one model's settings and keeps the others'.
    expect(await patchVoice({ [elevenMax]: null })).toEqual({
      [elevenMini]: { voice: "mini-voice-id" },
    });
    audio = await rotate({ language: "nb-NO" });
    expect(audio.input.transcription).toEqual({ language: "no" });
    expect(audio.output).toEqual({ format: { type: "audio/pcm" } });
    expect(audio.input.turn_detection).toEqual({ type: "semantic_vad", eagerness: "high" });

    // A voice the ElevenLabs account cannot use gets a clear, non-retryable answer.
    const rejectedVoice = await attemptRotation({ voiceSettings: { voice: "unknown-voice-id" } });
    expect(rejectedVoice.status).toBe(409);
    expect(await rejectedVoice.json()).toMatchObject({
      error: {
        code: "ELEVENLABS_REALTIME_VOICE_UNAVAILABLE",
        message: expect.stringContaining("Add it to My Voices in ElevenLabs"),
        retryable: false,
        details: { reason: "voice_unavailable" },
      },
    });

    // Settings outside the contract, such as an unsupported speed, are rejected.
    expect(
      UpdateWorkspaceSettingsRequest.safeParse({ realtimeVoice: { [elevenMax]: { speed: 1.2 } } })
        .success,
    ).toBe(false);
  });

  test("an organization ElevenLabs key and voice defaults reach workspaces without their own", async () => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const elevenMax = "workspace-elevenlabs/eleven_realtime_v1_max";
    const [workspace] =
      await shared.admin`select account_id from workspaces where id = ${value.workspaceId}`;
    const organizationId = workspace!.account_id as string;
    const catalogModel = async () => {
      const response = await app.request(
        `http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`,
        { headers: value.headers },
      );
      expect(response.status).toBe(200);
      const catalog = (await response.json()) as {
        models: Array<Record<string, unknown> & { id: string }>;
      };
      return catalog.models.find((model) => model.id === elevenMax)!;
    };
    expect(await catalogModel()).toMatchObject({
      available: false,
      unavailableReason: "Connect an ElevenLabs key",
    });

    // The organization connects one key and sets a default voice for the model.
    await upsertOrganizationModelProviderConnection(client.db, {
      organizationId,
      actorSubjectId: value.subjectId,
      providerKind: "elevenlabs",
      credentialEncrypted: encryptEnvironmentValue(encryptionKey, "organization-elevenlabs-key"),
      credentialDigest: "organization-elevenlabs-digest",
      operationId: crypto.randomUUID(),
      expectedVersion: 0,
    });
    await updateOrganizationModelDefaults(client.db, {
      organizationId,
      actorSubjectId: value.subjectId,
      patch: { realtimeVoice: { [elevenMax]: { voice: "org-voice-id", turnEagerness: "low" } } },
    });
    expect(await catalogModel()).toMatchObject({
      available: true,
      organizationVoiceSettings: { voice: "org-voice-id", turnEagerness: "low" },
    });
    expect((await catalogModel()).workspaceVoiceSettings).toBeUndefined();

    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: elevenMax,
    };
    const startedResponse = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(proof),
    });
    expect(startedResponse.status).toBe(201);
    const started = (await startedResponse.json()) as {
      mode: { id: string; version: number; connectionEpoch: number };
    };
    let expectedConnectionEpoch = started.mode.connectionEpoch;
    let rotate = false;
    const connect = async () => {
      const response = await app.request(`${base}/websocket`, {
        method: "POST",
        headers: value.headers,
        body: JSON.stringify({
          realtimeId: started.mode.id,
          operationId: crypto.randomUUID(),
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          expectedVersion: started.mode.version,
          expectedConnectionEpoch,
          rotate,
          language: "en-US",
        }),
      });
      expect(response.status).toBe(200);
      const connected = (await response.json()) as { connectionEpoch: number };
      expectedConnectionEpoch = connected.connectionEpoch;
      rotate = true;
      const mint = elevenLabsMints.at(-1)!;
      const audio = (
        mint.body as {
          session: { audio: { input: { turn_detection: unknown }; output: { voice?: string } } };
        }
      ).session.audio;
      return { key: mint.headers.get("xi-api-key"), audio };
    };

    // No workspace key or settings: the organization's key and voice.
    let minted = await connect();
    expect(minted.key).toBe("organization-elevenlabs-key");
    expect(minted.audio.output.voice).toBe("org-voice-id");
    expect(minted.audio.input.turn_detection).toEqual({ type: "semantic_vad", eagerness: "low" });

    // The workspace's own key and settings win over the organization's.
    await createConnection(client.db, {
      accountId: organizationId,
      workspaceId: value.workspaceId,
      subjectId: null,
      providerDomain: "api.elevenlabs.io",
      kind: "api_key",
      credentialEncrypted: encryptEnvironmentValue(
        encryptionKey,
        JSON.stringify({ apiKey: "workspace-elevenlabs-key" }),
      ),
      metadata: { credentialRole: "elevenlabs", credentialLabel: "ElevenLabs" },
      createdBySubjectId: value.subjectId,
    });
    await updateWorkspaceSettings(client.db, value.workspaceId, {
      realtimeVoice: { [elevenMax]: { voice: "workspace-voice-id" } },
    });
    minted = await connect();
    expect(minted.key).toBe("workspace-elevenlabs-key");
    expect(minted.audio.output.voice).toBe("workspace-voice-id");
    // Settings replace the organization's per model, not field by field.
    expect(minted.audio.input.turn_detection).toEqual({ type: "semantic_vad", eagerness: "high" });
    expect(await catalogModel()).toMatchObject({
      workspaceVoiceSettings: { voice: "workspace-voice-id" },
      organizationVoiceSettings: { voice: "org-voice-id", turnEagerness: "low" },
    });
  });

  test("the catalog marks the default voice model the organization and the workspace chose", async () => {
    const value = await fixture();
    const elevenMax = "workspace-elevenlabs/eleven_realtime_v1_max";
    const elevenMini = "workspace-elevenlabs/eleven_realtime_v1_mini";
    const [workspace] =
      await shared.admin`select account_id from workspaces where id = ${value.workspaceId}`;
    const organizationId = workspace!.account_id as string;
    const defaults = async () => {
      const response = await app.request(
        `http://x/v1/workspaces/${value.workspaceId}/realtime-model-catalog`,
        { headers: value.headers },
      );
      expect(response.status).toBe(200);
      const catalog = (await response.json()) as {
        models: Array<{ id: string; workspaceDefault?: boolean; organizationDefault?: boolean }>;
      };
      return {
        workspace: catalog.models.filter((model) => model.workspaceDefault).map((m) => m.id),
        organization: catalog.models.filter((model) => model.organizationDefault).map((m) => m.id),
      };
    };
    // Nothing chosen: voice stays automatic.
    expect(await defaults()).toEqual({ workspace: [], organization: [] });

    const saved = await updateOrganizationModelDefaults(client.db, {
      organizationId,
      actorSubjectId: value.subjectId,
      patch: { realtimeDefaultModel: elevenMax },
    });
    expect(saved.realtimeDefaultModel).toBe(elevenMax);
    expect(await defaults()).toEqual({ workspace: [], organization: [elevenMax] });

    // The workspace's own choice is reported next to the organization's.
    await updateWorkspaceSettings(client.db, value.workspaceId, {
      realtimeDefaultModel: elevenMini,
    });
    expect(await defaults()).toEqual({ workspace: [elevenMini], organization: [elevenMax] });

    // Null follows the organization again; an unrelated patch keeps the choice.
    await updateWorkspaceSettings(client.db, value.workspaceId, { realtimeDefaultModel: null });
    const kept = await updateOrganizationModelDefaults(client.db, {
      organizationId,
      actorSubjectId: value.subjectId,
      patch: { realtimeVoice: { [elevenMax]: { voice: "org-voice-id" } } },
    });
    expect(kept.realtimeDefaultModel).toBe(elevenMax);
    expect(await defaults()).toEqual({ workspace: [], organization: [elevenMax] });

    const cleared = await updateOrganizationModelDefaults(client.db, {
      organizationId,
      actorSubjectId: value.subjectId,
      patch: { realtimeDefaultModel: null },
    });
    expect(cleared.realtimeDefaultModel).toBeNull();
    expect(await defaults()).toEqual({ workspace: [], organization: [] });

    // Only realtime voice model ids are accepted.
    expect(
      UpdateOrganizationModelDefaultsRequest.safeParse({ realtimeDefaultModel: "codex/sol" })
        .success,
    ).toBe(false);
    expect(
      UpdateWorkspaceSettingsRequest.safeParse({ realtimeDefaultModel: "codex/sol" }).success,
    ).toBe(false);
  });

  test("keeps omission-compatible clients on immediate idempotent activation during rollout", async () => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
    };
    const startedResponse = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(proof),
    });
    const started = (await startedResponse.json()) as { mode: { id: string; version: number } };
    const firstRequest = {
      realtimeId: started.mode.id,
      operationId: crypto.randomUUID(),
      browserInstanceId: proof.browserInstanceId,
      ownerKey: proof.ownerKey,
      expectedVersion: started.mode.version,
      expectedConnectionEpoch: 1,
      rotate: false,
      sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
      version: "v3",
    };
    const callsBefore = providerCalls;
    const configsBefore = providerConfigReads;
    const initialResponse = await app.request(`${base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(firstRequest),
    });
    expect(initialResponse.status).toBe(200);
    const initial = (await initialResponse.json()) as {
      connectionEpoch: number;
      modeVersion: number;
    };
    expect(initial).toMatchObject({ connectionEpoch: 1, modeVersion: started.mode.version });

    const rotationRequest = {
      ...firstRequest,
      operationId: crypto.randomUUID(),
      expectedVersion: initial.modeVersion,
      expectedConnectionEpoch: initial.connectionEpoch,
      rotate: true,
    };
    const rotatedResponse = await app.request(`${base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(rotationRequest),
    });
    expect(rotatedResponse.status).toBe(200);
    const rotated = (await rotatedResponse.json()) as {
      connectionId: string;
      connectionEpoch: number;
      modeVersion: number;
      replay: boolean;
    };
    expect(rotated).toMatchObject({
      connectionEpoch: 2,
      modeVersion: initial.modeVersion + 1,
      replay: false,
    });
    expect(providerCalls).toBe(callsBefore + 2);
    // A new physical provider call still acquires/fences its own operation,
    // but does not fetch unchanged account-bound configuration a second time.
    expect(providerConfigReads).toBe(configsBefore + 1);

    const replay = await app.request(`${base}/webrtc`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(rotationRequest),
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toMatchObject({
      connectionId: rotated.connectionId,
      connectionEpoch: rotated.connectionEpoch,
      modeVersion: rotated.modeVersion,
      replay: true,
    });
    expect(providerCalls).toBe(callsBefore + 2);
  });

  test("syncs finalized V3 ledger entries through the active epoch", async () => {
    const value = await fixture();
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model: "gpt-live-1-boulder-alpha",
    };
    const startedResponse = await app.request(base, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify(proof),
    });
    const started = (await startedResponse.json()) as { mode: { id: string; version: number } };
    const connectionOperationId = crypto.randomUUID();
    const claimed = await withWorkspaceRls(client.db, value.workspaceId, (scopedDb) =>
      scopedDb.transaction((tx) =>
        claimSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
          workspaceId: value.workspaceId,
          sessionId: value.sessionId,
          realtimeId: started.mode.id,
          operationId: connectionOperationId,
          ownerSubjectId: value.subjectId,
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          expectedVersion: started.mode.version,
          expectedConnectionEpoch: 1,
          rotate: false,
        }),
      ),
    );
    await withWorkspaceRls(client.db, value.workspaceId, (scopedDb) =>
      scopedDb.transaction((tx) =>
        completeSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
          workspaceId: value.workspaceId,
          sessionId: value.sessionId,
          realtimeId: started.mode.id,
          connectionId: claimed.connection.id,
          operationId: connectionOperationId,
          connectionEpoch: 1,
          sdpAnswer: "v=0\r\na=answer:api-test\r\n",
        }),
      ),
    );
    await withWorkspaceRls(client.db, value.workspaceId, (scopedDb) =>
      scopedDb.transaction((tx) =>
        activateSessionRealtimeConnectionInTransaction(tx as unknown as Database, {
          workspaceId: value.workspaceId,
          sessionId: value.sessionId,
          realtimeId: started.mode.id,
          connectionId: claimed.connection.id,
          operationId: connectionOperationId,
          ownerSubjectId: value.subjectId,
          browserInstanceId: proof.browserInstanceId,
          ownerKey: proof.ownerKey,
          expectedVersion: started.mode.version,
          expectedConnectionEpoch: 1,
          connectionEpoch: 1,
        }),
      ),
    );
    const response = await app.request(`${base}/${started.mode.id}/sync`, {
      method: "POST",
      headers: value.headers,
      body: JSON.stringify({
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: started.mode.version,
        connectionId: claimed.connection.id,
        connectionEpoch: 1,
        entries: [
          {
            operationId: crypto.randomUUID(),
            kind: "user_transcript",
            text: "finalized API voice input",
            payload: { turnId: "api-user-turn-1" },
          },
        ],
      }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      accepted: [{ replay: false, entry: { kind: "user_transcript" } }],
    });
  });
});

describe("the spoken stop", () => {
  /** A call that has asked for its connection, on the API with or without the feature. */
  async function connected(
    api: Hono,
    enabled: boolean | undefined,
    model = "opengeni-azure/gpt-live-1.2",
  ) {
    const value = await fixture();
    if (enabled !== undefined)
      await updateWorkspaceSettings(client.db, value.workspaceId, {
        voiceSpokenStopEnabled: enabled,
      });
    const base = `http://x/v1/workspaces/${value.workspaceId}/sessions/${value.sessionId}/realtime`;
    const post = (path: string, body: unknown, headers = value.headers) =>
      api.request(`${base}${path}`, { method: "POST", headers, body: JSON.stringify(body) });
    const proof = {
      operationId: crypto.randomUUID(),
      browserInstanceId: `browser-${crypto.randomUUID()}`,
      ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
      model,
    };
    const { mode } = (await (await post("", proof)).json()) as {
      mode: { id: string; version: number };
    };
    const connect = () =>
      post("/webrtc", {
        realtimeId: mode.id,
        operationId: "77777777-7777-4777-8777-777777777777",
        browserInstanceId: proof.browserInstanceId,
        ownerKey: proof.ownerKey,
        expectedVersion: mode.version,
        expectedConnectionEpoch: 1,
        rotate: false,
        browserActivation: "required",
        sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n",
        version: "v3",
      });
    const first = await connect();
    expect(first.status).toBe(200);
    const answer = (await first.json()) as Record<string, unknown>;
    const again = (await (await connect()).json()) as Record<string, unknown>;
    expect(again.replay).toBe(true);
    return {
      ...value,
      answer,
      again,
      mode,
      base,
      post,
      check: (said: string, headers = value.headers) =>
        post(`/${mode.id}/spoken-stop`, { said, saying: "On Tuesday, and" }, headers),
      ended: (body: unknown) => post(`/${mode.id}/spoken-stop/ended`, body),
    };
  }

  test.each([undefined, true])(
    "off for the deployment, a workspace that says %p gets the answers it had",
    async (enabled) => {
      const asked = spokenStopRequests.length;
      const live = await connected(app, enabled);
      expect(Object.keys(live.answer).sort()).toEqual([
        "connectionEpoch",
        "connectionId",
        "modeVersion",
        "model",
        "replay",
        "sdp",
        "startupFenceSequence",
        "version",
      ]);
      expect(Object.keys(live.again).sort()).toEqual(Object.keys(live.answer).sort());
      expect((await live.check("Stopp!")).status).toBe(404);
      expect(spokenStopRequests).toHaveLength(asked);
    },
  );

  test("not on in a workspace that hasn't turned it on, nor for another kind of voice", async () => {
    const off = await connected(spokenStopApp, undefined);
    expect(off.answer).not.toHaveProperty("spokenStop");
    expect((await off.check("Stopp!")).status).toBe(404);
    const other = await connected(spokenStopApp, true, "gpt-live-1-boulder-alpha");
    expect(other.answer).not.toHaveProperty("spokenStop");
  });

  test("on, the call says so and checks words, only for the person in the call", async () => {
    const live = await connected(spokenStopApp, true);
    expect(live.answer.spokenStop).toBe(true);
    expect(live.again.spokenStop).toBe(true);
    quietProbability = 0.6;
    const stop = await live.check("Stopp!");
    expect(stop.status).toBe(200);
    expect(await stop.json()).toEqual({ stop: true });
    expect(spokenStopRequests.at(-1)!.input).toBe(
      'The assistant was saying: "On Tuesday, and"\nThe person said: "Stopp!"',
    );
    quietProbability = 0.59;
    expect(await (await live.check("Stopp heisen")).json()).toEqual({ stop: false });
    const asked = spokenStopRequests.length;
    expect((await live.check("x".repeat(5_000))).status).toBe(422);
    const stranger = await fixture();
    expect((await live.check("Stopp!", stranger.headers)).status).toBeGreaterThanOrEqual(400);
    expect(spokenStopRequests).toHaveLength(asked);
  });

  test("counts checks and mutes, and never repeats the words", async () => {
    const live = await connected(spokenStopApp, true);
    spokenStopMetrics.length = 0;
    quietProbability = new Error("refused: secret words");
    const failed = await live.check("secret words");
    expect(failed.status).toBe(502);
    expect(await failed.text()).not.toContain("secret");
    expect((await live.ended({ durationMs: 1_200, endedBy: "button" })).status).toBe(204);
    expect((await live.ended({ durationMs: 9_000, endedBy: "button" })).status).toBe(204);
    expect((await live.ended({ durationMs: 1, endedBy: "secret words" })).status).toBe(422);
    const seen = JSON.stringify(spokenStopMetrics);
    expect(seen).not.toContain("secret");
    expect(
      spokenStopMetrics.filter((metric) => metric.labels).map((metric) => metric.labels),
    ).toEqual([{ outcome: "failed" }, { ended_by: "button_quick" }, { ended_by: "button" }]);
  });

  test("a person who is checked too often gets a time to wait", async () => {
    const live = await connected(spokenStopApp, true);
    quietProbability = 0;
    let limited: Response | null = null;
    for (let count = 0; count < 60 && !limited; count += 1) {
      const response = await live.check("mm");
      if (response.status === 429) limited = response;
    }
    expect(Number(limited!.headers.get("retry-after"))).toBeGreaterThan(0);
  });
});
