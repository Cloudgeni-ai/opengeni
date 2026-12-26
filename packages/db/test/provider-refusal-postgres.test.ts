import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSessionForSubject,
  getTurnProviderRefusal,
  initializeSessionStartAtomically,
} from "../src/index";

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("provider-refusal");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

test("a refused attempt keeps the provider's reason, and its events and session don't", async () => {
  const suffix = crypto.randomUUID();
  const subjectId = `subject-${suffix}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Provider refusal",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Provider refusal",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "work",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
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
  const turnId = claimed.turn.id;
  expect(await getTurnProviderRefusal(client.db, workspaceId, session.id, turnId)).toBeNull();

  const providerRefusal = { category: "synthetic_policy", explanation: "synthetic explanation" };
  const settled = await applySessionTurnSettlement(client.db, workspaceId, {
    sessionId: session.id,
    turnId,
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
  expect(settled.action).toBe("settled");
  expect(await getTurnProviderRefusal(client.db, workspaceId, session.id, turnId)).toEqual(
    providerRefusal,
  );
  expect(
    await getTurnProviderRefusal(client.db, workspaceId, crypto.randomUUID(), turnId),
  ).toBeNull();

  const events = await shared.admin`
    select payload::text as payload from session_events where session_id = ${session.id}`;
  expect(events.length).toBeGreaterThan(1);
  expect(JSON.stringify(events)).not.toContain("synthetic");
  const detail = await getSessionForSubject(client.db, workspaceId, session.id, subjectId);
  expect(detail?.failureDiagnostics?.turnId).toBe(turnId);
  expect(JSON.stringify(detail)).not.toContain("synthetic");
}, 60_000);
