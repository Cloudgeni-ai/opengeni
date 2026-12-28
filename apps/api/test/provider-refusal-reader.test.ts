import { afterAll, beforeAll, expect, test } from "bun:test";
import { Hono } from "hono";
import { signDelegatedAccessToken, type Session } from "@opengeni/contracts";
import type { ApiRouteDeps } from "@opengeni/core";
import {
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  stampActionAuditProvenance,
  type ActionAuditProvenance,
} from "../src/http/disconnect-audit-actor";
import { registerSessionRoutes } from "../src/routes/sessions";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("provider-refusal-reader");
  if (!acquired) throw new Error("PostgreSQL unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

test("only a person in the app reads why the provider refused", async () => {
  const subjectId = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: subjectId,
    accountName: "Refusal API",
    workspaceExternalSource: "test",
    workspaceExternalId: subjectId,
    workspaceName: "Refusal API",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "test",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`could not claim fixture: ${claimed.reason}`);
  const providerRefusal = { category: "synthetic_policy", explanation: "synthetic explanation" };
  await applySessionTurnSettlement(client.db, workspaceId, {
    sessionId: session.id,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId,
    turnStatus: "failed",
    sessionStatus: "failed",
    activeTurnId: null,
    providerRefusal,
    events: [
      { type: "turn.failed", payload: { error: "Refused.", code: "provider_safety_refusal" } },
      { type: "session.status.changed", payload: { status: "failed" } },
    ],
  });

  const secret = "provider-refusal-reader-test";
  const app = new Hono();
  registerSessionRoutes(app, {
    settings: testSettings({ productAccessMode: "managed", delegationSecret: secret }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {},
    githubStateSecret: "test",
    objectStorage: null,
    documentIndexer: { indexDocument: async () => {} },
    getDocumentServices: () => ({}),
  } as unknown as ApiRouteDeps);
  const read = async (
    principalKind: "human_session" | "service",
    actingAs?: ActionAuditProvenance,
  ) => {
    const token = await signDelegatedAccessToken(secret, {
      accountId: grant.accountId,
      workspaceId,
      subjectId,
      permissions: ["sessions:read"],
      principalKind,
      exp: Math.floor(Date.now() / 1000) + 3600,
    });
    const request = new Request(
      `http://api.test/v1/workspaces/${workspaceId}/sessions/${session.id}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (actingAs) stampActionAuditProvenance(request, actingAs);
    const response = await app.request(request);
    expect(response.status).toBe(200);
    return ((await response.json()) as Session).failureDiagnostics!.payload as Record<
      string,
      unknown
    >;
  };

  const person = await read("human_session");
  expect(person.providerRefusal).toEqual(providerRefusal);
  // An agent's app action runs as the person, and says so on the request.
  const agent = await read("human_session", { source: "agent", principalKind: "human_session" });
  const key = await read("service");
  for (const payload of [agent, key]) {
    expect(payload.code).toBe("provider_safety_refusal");
    expect(payload).not.toHaveProperty("providerRefusal");
    expect({ ...payload, providerRefusal }).toEqual(person);
  }
}, 60_000);
