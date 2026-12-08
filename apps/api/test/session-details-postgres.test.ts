import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { encodeContextParts, SessionDetailsResponse } from "@opengeni/contracts";
import type { SessionWorkflowClient } from "@opengeni/core";
import {
  claimSessionWorkForAttempt,
  createConnection,
  createDb,
  createOrganizationApiKey,
  createSession,
  createWorkspace,
  ensureExternalIdentity,
  initializeSessionStartAtomically,
  recordModelCallFact,
  withSessionRlsActorContext,
  type DbClient,
} from "@opengeni/db";
import { buildProviderRequestCapture } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp, type AppDependencies } from "../src/app";

let shared: SharedTestDatabase;
let db: DbClient;
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("session-details");
  if (!acquired) throw new Error("Session details requires real PostgreSQL");
  shared = acquired;
  db = createDb(shared.appUrl);
}, 180_000);
afterAll(async () => {
  await db?.close();
  await shared?.release();
});

const noop = async () => undefined;

async function fixture() {
  const [account] =
    await shared.admin`insert into managed_accounts (name) values ('Session details fixture') returning id`;
  const accountId = String(account!.id);
  const workspace = await createWorkspace(db.db, { accountId, name: "Details workspace" });
  const token = crypto.randomUUID();
  await createOrganizationApiKey(db.db, {
    accountId,
    name: "Service fixture",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: [
      "workspace:read",
      "members:manage",
      "sessions:read",
      "sessions:create",
      "sessions:control",
      "account:admin",
    ],
  });
  const app = createApp({
    db: db.db,
    bus: new MemoryEventBus(),
    settings: testSettings({
      productAccessMode: "configured",
      sandboxBackend: "none",
      // Every deployment lists its own first-party server.
      mcpServers: [
        {
          id: "opengeni",
          name: "Opengeni",
          url: "http://127.0.0.1:1/mcp",
          cacheToolsList: false,
        },
      ],
    }),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
    } as unknown as SessionWorkflowClient,
    managedAuth: null,
  } as unknown as AppDependencies);
  const source = "example:instance";
  const owner = await ensureExternalIdentity(db.db, {
    accountId,
    source,
    externalId: crypto.randomUUID(),
  });
  const other = await ensureExternalIdentity(db.db, {
    accountId,
    source,
    externalId: crypto.randomUUID(),
  });
  const service = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  for (const identity of [owner, other]) {
    const added = await app.request(`/v1/workspaces/${workspace.id}/external-members`, {
      method: "POST",
      headers: service,
      body: JSON.stringify({
        identity: { source, externalId: identity.externalId },
        permissions: ["workspace:read", "sessions:read", "sessions:create", "sessions:control"],
        operationId: crypto.randomUUID(),
      }),
    });
    expect(added.status).toBe(200);
  }
  const asUser = (identity: { externalId: string }) => ({
    ...service,
    "x-opengeni-external-actor": encodeURIComponent(
      JSON.stringify({ mode: "external", identity: { source, externalId: identity.externalId } }),
    ),
  });
  await shared.admin`insert into session_tenancy_activations (account_id, activation_version, inventory_digest, parity_digest, activated_by)
    values (${accountId}, 1, ${"1".repeat(64)}, ${"2".repeat(64)}, 'session-details-test')`;
  await shared.admin`insert into organization_private_session_settings (account_id, enabled, version, updated_by_membership_id)
    values (${accountId}, true, 1, null) on conflict (account_id) do update set enabled = true`;
  const create = (visibility: "user_private" | "workspace_shared") =>
    withSessionRlsActorContext({ subjectId: owner.subjectId }, () =>
      createSession(db.db, {
        accountId,
        workspaceId: workspace.id,
        initialMessage: "Details work",
        resources: [],
        metadata: {},
        visibility,
        createdBy: { kind: "subject", subjectId: owner.subjectId },
        subjectId: owner.subjectId,
        model: "test-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        instructions: "Answer briefly.",
      }),
    );
  return {
    app,
    accountId,
    workspace,
    privateSession: await create("user_private"),
    sharedSession: await create("workspace_shared"),
    owner: asUser(owner),
    other: asUser(other),
  };
}

async function claimFirstTurn(accountId: string, workspaceId: string, sessionId: string) {
  const started = await initializeSessionStartAtomically(db.db, {
    accountId,
    workspaceId,
    sessionId,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  if (!started.turn) throw new Error("initial turn was not created");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(db.db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);
  return {
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
}

const details = async (
  f: Awaited<ReturnType<typeof fixture>>,
  sessionId: string,
  headers: Record<string, string>,
) => {
  const response = await f.app.request(
    `/v1/workspaces/${f.workspace.id}/sessions/${sessionId}/details`,
    { headers },
  );
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
    body: await response.json(),
  };
};

test("a chat's details come from its latest captured request and the provider's count", async () => {
  const f = await fixture();
  const sessionId = f.sharedSession.id;

  // Before any model request: what is known, and nulls for what is not.
  const fresh = await details(f, sessionId, f.owner);
  expect(fresh.status).toBe(200);
  expect(fresh.cacheControl).toBe("private, no-store");
  expect(SessionDetailsResponse.parse(fresh.body)).toEqual({
    sessionId,
    context: null,
    connections: { total: 0, needsReconnect: 0 },
    instructions: null,
    knowledge: expect.any(Object),
  });

  const attempt = await claimFirstTurn(f.accountId, f.workspace.id, sessionId);
  const capture = buildProviderRequestCapture({
    provider: "openai",
    requestIndex: 1,
    body: JSON.stringify({
      model: "test-model",
      instructions: "Be careful. ".repeat(500),
      tools: [{ type: "function", name: "search", parameters: { type: "object" } }],
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "hello ".repeat(300) }],
        },
        { type: "function_call_output", call_id: "c", output: "data ".repeat(800) },
        { type: "message", role: "user", content: [{ type: "input_image", image_url: "data:x" }] },
      ],
    }),
  });
  // What the worker records with the response's usage: the request's summary,
  // paired with the provider's count that becomes the chat's input tokens.
  await recordModelCallFact(db.db, {
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    sessionId,
    turnId: attempt.turnId,
    sourceKey: "response:1",
    provider: "openai",
    providerApi: "responses",
    model: "test-model",
    billingPath: "external",
    pricedCostMicros: 0,
    inputTokens: 9_123,
    contextContributions: [
      { source: "workspace_instruction_policy", items: 2, utf8Bytes: 100, estimatedTokens: 25 },
      { source: "runtime_skill_catalog", items: 4, utf8Bytes: 100, estimatedTokens: 25 },
    ],
    contextSummary: {
      v: 1,
      inputTokens: 9_123,
      windowTokens: 272_000,
      compactAtTokens: 244_800,
      parts: capture.contextParts ? encodeContextParts(capture.contextParts) : null,
    },
    occurredAt: new Date("2026-12-08T10:00:00.000Z"),
  });
  await shared.admin`update sessions set last_input_tokens = 9_123 where id = ${sessionId}`;

  const read = await details(f, sessionId, f.owner);
  expect(read.status).toBe(200);
  const body = SessionDetailsResponse.parse(read.body);
  expect(body.context?.usedTokens).toBe(9_123);
  expect(body.context?.windowTokens).toBe(272_000);
  expect(body.context?.compactAtTokens).toBe(244_800);
  expect(body.context?.capturedAt).toBe("2026-12-08T10:00:00.000Z");
  const parts = body.context!.parts!;
  expect(parts.reduce((sum, part) => sum + part.tokens, 0)).toBe(9_123);
  expect([...parts].sort((a, b) => b.tokens - a.tokens)).toEqual(parts);
  expect(new Set(parts.map((part) => part.id))).toEqual(
    new Set(["instructions", "tools", "conversation", "tool_results", "files"]),
  );
  // Two policy layers plus the chat's own instructions.
  expect(body.instructions).toEqual({ active: 3 });
  expect(body.knowledge).toEqual({ active: 2, scopes: ["organization", "workspace"] });

  // Another member who can read the shared chat gets the same summary.
  const peer = await details(f, sessionId, f.other);
  expect(peer.status).toBe(200);
  expect(peer.body).toEqual(read.body);

  // A count from another request (a compaction reset, a later call that
  // recorded no summary) is never paired with this summary's breakdown,
  // window or threshold, which may describe another request or model.
  await shared.admin`update sessions set last_input_tokens = 9_124 where id = ${sessionId}`;
  const unpaired = SessionDetailsResponse.parse((await details(f, sessionId, f.owner)).body);
  expect(unpaired.context).toEqual({
    usedTokens: 9_124,
    windowTokens: null,
    compactAtTokens: null,
    parts: null,
    capturedAt: null,
  });

  // A summary that does not validate is stored as unknown and never costs the fact.
  const unknown = await recordModelCallFact(db.db, {
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    sessionId,
    turnId: attempt.turnId,
    sourceKey: "response:2",
    provider: "openai",
    providerApi: "responses",
    model: "test-model",
    billingPath: "external",
    pricedCostMicros: 0,
    inputTokens: 9_124,
    contextSummary: { v: 1, inputTokens: -1 } as never,
  });
  expect(unknown.inputTokens).toBe(9_124);
  const [stored] =
    await shared.admin`select context_summary from model_call_facts where source_key = 'response:2' and session_id = ${sessionId}`;
  expect(stored!.context_summary).toBeNull();
}, 120_000);

test("a private chat's details are its owner's only", async () => {
  const f = await fixture();
  const own = await details(f, f.privateSession.id, f.owner);
  expect(own.status).toBe(200);
  const body = SessionDetailsResponse.parse(own.body);
  expect(body.knowledge).toEqual({
    active: 3,
    scopes: ["organization", "workspace", "personal"],
  });
  const denied = await details(f, f.privateSession.id, f.other);
  const absent = await details(f, crypto.randomUUID(), f.other);
  expect([denied.status, absent.status]).toEqual([404, 404]);
  const withoutRequestId = (response: { error: Record<string, unknown> }) => ({
    ...response.error,
    requestId: undefined,
  });
  expect(withoutRequestId(denied.body)).toEqual(withoutRequestId(absent.body));
}, 120_000);

test("a connector whose shared account stopped working counts as needing reconnect", async () => {
  const f = await fixture();
  const sessionId = f.sharedSession.id;
  await shared.admin`insert into session_mcp_servers (account_id, workspace_id, session_id, server_id, name, url, connection_ref)
    values (${f.accountId}, ${f.workspace.id}, ${sessionId}, 'crm', 'CRM', 'https://crm.example.com/mcp',
      ${shared.admin.json({ providerDomain: "crm.example.com", kind: "oauth2" })}),
    (${f.accountId}, ${f.workspace.id}, ${sessionId}, 'wiki', 'Wiki', 'https://wiki.example.com/mcp', null)`;
  await shared.admin`update sessions set tools = tools || ${shared.admin.json([
    { kind: "mcp", id: "crm" },
    { kind: "mcp", id: "wiki" },
  ])} where id = ${sessionId}`;
  const before = SessionDetailsResponse.parse((await details(f, sessionId, f.owner)).body);
  expect(before.connections).toEqual({ total: 2, needsReconnect: 0 });

  const connection = await createConnection(db.db, {
    accountId: f.accountId,
    workspaceId: f.workspace.id,
    subjectId: null,
    providerDomain: "crm.example.com",
    kind: "oauth2",
    credentialEncrypted: "unused-ciphertext",
  });
  await shared.admin`update connections set status = 'needs_reauth' where id = ${connection.id}`;
  // A new tool-policy version is a new cache key; the reconnect state is read fresh.
  await shared.admin`update sessions set tool_policy_version = tool_policy_version + 1 where id = ${sessionId}`;
  const after = SessionDetailsResponse.parse((await details(f, sessionId, f.owner)).body);
  expect(after.connections).toEqual({ total: 2, needsReconnect: 1 });

  // Two connectors of one provider each count.
  await shared.admin`insert into session_mcp_servers (account_id, workspace_id, session_id, server_id, name, url, connection_ref)
    values (${f.accountId}, ${f.workspace.id}, ${sessionId}, 'crm-eu', 'CRM EU', 'https://crm.example.com/eu/mcp',
      ${shared.admin.json({ providerDomain: "crm.example.com", kind: "oauth2" })})`;
  await shared.admin`update sessions set tools = tools || ${shared.admin.json([
    { kind: "mcp", id: "crm-eu" },
  ])}, tool_policy_version = tool_policy_version + 1 where id = ${sessionId}`;
  const both = SessionDetailsResponse.parse((await details(f, sessionId, f.owner)).body);
  expect(both.connections).toEqual({ total: 3, needsReconnect: 2 });
}, 120_000);
