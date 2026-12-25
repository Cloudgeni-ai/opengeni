import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  type AccessGrant,
  CreateScheduledTaskRequest,
  type SessionAuthorizationSurface,
  UpdateScheduledTaskRequest,
  organizationAccessPresetPermissions,
} from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import {
  createDb,
  createScheduledTask,
  createSession,
  listScheduledTasks,
  ensureManagedAccessForUser,
  withSessionRlsActorContext,
  type AntigravityFetch,
} from "@opengeni/db";
import { synchronizeCanonicalHumanLoginBindings } from "@opengeni/db/canonical-human-identities";
import {
  type ApiRouteDeps,
  checkLimit,
  coreRoutedSubscriptionFunding,
  createValidatedScheduledTask,
  loadAntigravityModelIds,
  resolveDefaultSessionModel,
  resolveScheduledTaskDefaultModel,
  resolveScheduledTaskPreflightModel,
  resolveWorkspaceModelSelection,
  validatedScheduledTaskUpdate,
} from "@opengeni/core";
import { projectWorkspaceModelCatalog } from "../src/model-catalog";
import { createApp } from "../src/app";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import { Hono } from "hono";
import type { OrganizationMcpCaller } from "../src/organization-mcp/caller";
import { callOrganizationAction } from "../src/organization-mcp/run";
import { registerAntigravityRoutes } from "../src/routes/antigravity";

setDefaultTimeout(180_000);
const realDb = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const origin = "https://app.example.test";
const redirect_uri = "https://auth.example.test/oauth-callback";
const model = "antigravity/gemini-3-pro";
const settings = testSettings({
  productAccessMode: "managed",
  publicBaseUrl: origin,
  sandboxBackend: "none",
  betterAuthSecret: "antigravity-route-secret-at-least-32-bytes",
  environmentsEncryptionKey: Buffer.alloc(32, 55).toString("base64"),
  antigravitySubscriptionEnabled: true,
  antigravitySubscriptionModels: ["gemini-3-pro", "gemini-3-flash"],
  antigravityOAuthClientId: "operator-web-client",
  antigravityOAuthClientSecret: "operator-secret",
  antigravityOAuthRedirectUri: redirect_uri,
  antigravityClientVersion: "1.2.3",
  antigravityClientBuild: "1000000001",
});
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb> | null = null;
let accountId = "";
let workspaceId = "";
let sharedWorkspaceId = "";
const userId = `antigravity-${crypto.randomUUID()}`;
const email = `${userId}@example.test`;
const sessionId = crypto.randomUUID();
const subjectId = `user:${userId}`;
let signedIn = true;
let googleSubject = "google-user-id";
let exchanges = 0;
let tokens = 0;
let challenge = "";

const send: AntigravityFetch = async (url, init) => {
  if (url === "https://oauth2.googleapis.com/token") {
    const form = new URLSearchParams(String(init.body));
    if (form.get("grant_type") === "authorization_code") {
      exchanges++;
      expect(Object.fromEntries(form)).toMatchObject({
        code: "fixture-code",
        client_id: "operator-web-client",
        client_secret: "operator-secret",
        redirect_uri,
      });
      challenge = createHash("sha256").update(form.get("code_verifier")!).digest("base64url");
    } else expect(form.get("refresh_token")).toBe("fixture-refresh");
    tokens++;
    return Response.json({
      access_token: `fixture-access-${tokens}`,
      refresh_token: "fixture-refresh",
      expires_in: 3600,
    });
  }
  expect(new Headers(init.headers).get("authorization")).toStartWith("Bearer fixture-access-");
  if (url === "https://www.googleapis.com/oauth2/v2/userinfo")
    return Response.json({ id: googleSubject, email: "owner@example.test", verified_email: true });
  if (url === "https://businessaicode.googleapis.com/v1beta:fetchLicenses")
    return Response.json({});
  if (url === "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist") {
    expect(JSON.parse(String(init.body))).toEqual({ metadata: { ideType: "ANTIGRAVITY" } });
    return Response.json({
      cloudaicompanionProject: "verified-project",
      currentTier: { id: "standard" },
    });
  }
  if (url === "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels") {
    expect(JSON.parse(String(init.body))).toEqual({ project: "verified-project" });
    return Response.json({
      models: {
        "gemini-3-pro": {},
        "gemini-3-flash": { requiresCredits: true },
        "gemini-other": {},
      },
    });
  }
  throw new Error("Unexpected Google call");
};

function api(enabled = true) {
  const deps = {
    bus: new MemoryEventBus(),
    workflowClient: {},
    objectStorage: null,
    documentIndexer: { indexDocument: async () => undefined },
    getDocumentServices: () => ({}),
    db: client?.db,
    settings: { ...settings, antigravitySubscriptionEnabled: enabled },
    githubStateSecret: "fixture-state-secret",
    antigravityFetch: send,
    managedAuth: {
      api: {
        getSession: async () => ({
          headers: new Headers(),
          response: signedIn
            ? {
                session: { id: sessionId, userId, expiresAt: new Date(Date.now() + 3_600_000) },
                user: { id: userId, email, name: "Owner" },
              }
            : null,
        }),
      },
    },
  } as never;
  // The off-path contract also runs without PostgreSQL. All other cases use
  // the full app, including the real session middleware and error handler.
  const app = client ? createApp(deps) : new Hono();
  if (!client) registerAntigravityRoutes(app, deps);
  return app;
}
function routes(enabled = true) {
  const app = api(enabled);
  return async (path: string, method = "GET", body?: unknown, source = origin) =>
    await app.request(origin + path, {
      method,
      headers: {
        cookie: "better-auth.session_token=owner",
        origin: source,
        "sec-fetch-site": "same-origin",
        "content-type": "application/json",
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
}
const root = (id = workspaceId) => `/v1/workspaces/${id}/antigravity`;
async function start(id = workspaceId, reconnectId?: string) {
  const result = await routes()(`${root(id)}/connect/start`, "POST", {
    scope: "user",
    accountId: reconnectId,
  });
  const text = await result.text();
  expect({ status: result.status, error: result.ok ? null : text }).toEqual({
    status: 200,
    error: null,
  });
  expect(text).not.toMatch(
    /operator-secret|fixture-access|fixture-refresh|code_verifier|verified-project/u,
  );
  const { authorizationUrl, connectToken } = JSON.parse(text);
  const url = new URL(authorizationUrl);
  expect(url.origin).toBe("https://accounts.google.com");
  expect(Object.fromEntries(url.searchParams)).toMatchObject({
    response_type: "code",
    client_id: "operator-web-client",
    redirect_uri,
    code_challenge_method: "S256",
    access_type: "offline",
    prompt: "consent",
    scope: "https://www.googleapis.com/auth/flexible-api",
  });
  expect(url.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{22}$/u);
  return {
    state: connectToken as string,
    oauthState: url.searchParams.get("state")!,
    challenge: url.searchParams.get("code_challenge")!,
  };
}

test("only an enabled, verified product enters the client model catalog", () => {
  const catalog = (enabled: boolean, antigravityModelIds: string[]) =>
    projectWorkspaceModelCatalog(
      resolveWorkspaceModelSelection({
        settings: { ...settings, antigravitySubscriptionEnabled: enabled },
        policy: null,
        codexSubscriptionActive: false,
        antigravityModelIds,
      }),
    ).models.filter((entry) => entry.id.startsWith("antigravity/"));
  expect(catalog(false, [model])).toEqual([]);
  expect(catalog(true, [])).toEqual([]);
  expect(catalog(true, [model, "antigravity/gemini-unauthorized"])).toMatchObject([
    {
      id: model,
      source: "antigravity",
      provider: "antigravity-subscription",
      credentialReadiness: { status: "ready" },
      policyAllowed: true,
    },
  ]);
});

test("disabled start, reconnect, callback, list and removal fail before auth, discovery or persistence", async () => {
  const request = routes(false);
  const path = root(crypto.randomUUID());
  expect((await request(path + "/connect/start", "POST", { scope: "user" })).status).toBe(404);
  expect(
    (
      await request(path + "/connect/start", "POST", {
        scope: "user",
        accountId: crypto.randomUUID(),
      })
    ).status,
  ).toBe(404);
  expect(
    (await request(path + "/connect/complete", "POST", { connectToken: "x", code: "fixture-code" }))
      .status,
  ).toBe(404);
  expect((await request(path + "/accounts")).status).toBe(404);
  expect((await request(path + "/accounts/invalid", "DELETE")).status).toBe(404);
  expect((await request(path + "/accounts/invalid", "PATCH", { label: "x" })).status).toBe(404);
  expect(
    (
      await request(path + "/accounts/invalid/allocator", "PATCH", {
        enabled: false,
        expectedVersion: 1,
      })
    ).status,
  ).toBe(404);
  expect(exchanges).toBe(0);
});

describe.skipIf(!realDb)("Antigravity web OAuth on the restricted PostgreSQL role", () => {
  beforeAll(async () => {
    shared = await acquireSharedTestDatabase("api-antigravity-routes");
    if (!shared) throw new Error("PostgreSQL required");
    client = createDb(shared.appUrl);
    await shared.admin`insert into auth_users (id,name,email,email_verified) values (${userId},'Owner',${email},true)`;
    await shared.admin`insert into auth_identities (id,user_id,provider_id,account_id) values (${crypto.randomUUID()},${userId},'credential',${userId})`;
    const identity = await synchronizeCanonicalHumanLoginBindings(client.db, userId);
    await shared.admin`insert into auth_sessions (id,user_id,token,expires_at,identity_id,identity_revision,auth_revision)
      values (${sessionId}, ${userId}, ${crypto.randomUUID()}, now()+interval '1 hour', ${identity.identityId},
        ${identity.identityRevision},${identity.authRevision})`;
    accountId = (await ensureManagedAccessForUser(client.db, { userId, email, name: "Owner" }))
      .defaultAccountId!;
    const [personal] = await shared.admin<
      { id: string }[]
    >`select personal_workspace_id::text as id from organization_memberships
      where account_id=${accountId}::uuid and subject_id=${subjectId}`;
    workspaceId = personal!.id;
    const [other] = await shared.admin<
      { id: string }[]
    >`insert into workspaces (account_id,name) values (${accountId}::uuid,'Shared') returning id::text as id`;
    sharedWorkspaceId = other!.id;
    await shared.admin`insert into workspace_memberships (account_id,workspace_id,subject_id,role,permissions)
      values (${accountId}::uuid,${sharedWorkspaceId}::uuid,${subjectId},'member','["workspace:read","connections:write"]'::jsonb)`;
    await shared.admin`insert into workspace_inference_controls (account_id,workspace_id) values (${accountId}::uuid,${sharedWorkspaceId}::uuid) on conflict do nothing`;
  }, 180_000);
  afterAll(async () => {
    await client?.close();
    await shared?.release();
  }, 60_000);

  test("browser, origin, personal scope and signed state are mandatory before any exchange", async () => {
    const request = routes();
    const path = root() + "/connect/start";
    expect((await request(path, "POST", { scope: "workspace" })).status).toBe(400);
    expect((await request(path, "POST", { scope: "user", project: "untrusted" })).status).toBe(400);
    expect(
      (await request(path, "POST", { scope: "user" }, "https://untrusted.example")).status,
    ).toBe(403);
    expect(
      (await request(path, "POST", { scope: "user", accountId: crypto.randomUUID() })).status,
    ).toBe(404);
    const { state, oauthState } = await start();
    const complete = (token: string, code: string, id = workspaceId) =>
      request(`${root(id)}/connect/complete`, "POST", { connectToken: token, code });
    expect((await complete(`${state}x`, "fixture-code")).status).toBe(400);
    // The pasted callback address must carry this sign-in's own state.
    expect(
      (await complete(state, `${redirect_uri}?code=fixture-code&state=wrong-state-xxxxxxxxxx`))
        .status,
    ).toBe(400);
    // Another workspace cannot finish this sign-in.
    expect((await complete(state, "fixture-code", sharedWorkspaceId)).status).toBe(400);
    expect(oauthState).toHaveLength(22);
    signedIn = false;
    try {
      expect((await request(`${root()}/accounts`)).status).toBe(401);
      expect((await request(path, "POST", { scope: "user" })).status).toBe(401);
      expect((await request(`${root()}/accounts/${crypto.randomUUID()}`, "DELETE")).status).toBe(
        401,
      );
      expect((await complete(state, "fixture-code")).status).toBe(401);
    } finally {
      signedIn = true;
    }
    expect(exchanges).toBe(0);
  });

  test("SUB-ELIG-05: only the owner gets the verified models; reconnect is fenced and disconnect removes admission", async () => {
    const request = routes();
    const context = { accountId, workspaceId, subjectId };
    const clientConfig = async (enabled = true) => {
      const response = await routes(enabled)(`/v1/config/client?workspaceId=${workspaceId}`);
      expect(response.status).toBe(200);
      const raw = await response.text();
      expect(raw).not.toMatch(/operator-secret|verified-project|fixture-access|fixture-refresh/u);
      const config = JSON.parse(raw);
      return {
        flag: config.antigravitySubscriptionEnabled,
        models: config.models
          .filter((entry: { id: string }) => entry.id.startsWith("antigravity/"))
          .map((entry: { id: string }) => entry.id),
      };
    };
    expect(await clientConfig()).toEqual({ flag: true, models: [] });
    const ids = (workspace = workspaceId, user = subjectId) =>
      loadAntigravityModelIds(client!.db, settings, {
        ...context,
        workspaceId: workspace,
        subjectId: user,
      });
    const funded = (selected: string, user: string | null = subjectId) =>
      coreRoutedSubscriptionFunding(client!.db, settings, {
        ...context,
        subjectId: user,
        model: selected,
      });
    expect(await ids()).toEqual([]);
    expect(await funded(model)).toBe(false);
    expect(
      await checkLimit(
        { db: client!.db, settings },
        {
          accountId,
          workspaceId,
          initiatingHumanSubjectId: subjectId,
          model,
          action: "agent_run:create",
          quantity: 1,
        },
      ),
    ).toMatchObject({ allowed: false, code: "subscription_unavailable" });
    const finish = async (state: string, id = workspaceId, code = "fixture-code") => {
      const result = await request(`${root(id)}/connect/complete`, "POST", {
        connectToken: state,
        code,
      });
      return (await result.json()).outcome as string;
    };
    // A task of the owner that names no model, saved as a person saves one.
    const scheduledTask = (workspace: string, taskModel?: string) =>
      createScheduledTask(client!.db, {
        accountId,
        workspaceId: workspace,
        name: "Model default",
        status: "active",
        schedule: { type: "interval", everySeconds: 3_600 },
        temporalScheduleId: `scheduled-task-${crypto.randomUUID()}`,
        runMode: "new_session_per_run",
        overlapPolicy: "allow_concurrent",
        agentConfig: {
          prompt: "Check in",
          resources: [],
          tools: [],
          metadata: {},
          ...(taskModel ? { model: taskModel } : {}),
        },
        createdBy: { kind: "subject", subjectId },
        metadata: {},
      });
    const savedBeforeConnecting = await scheduledTask(workspaceId);
    const auth = await start(sharedWorkspaceId);
    // The person may paste the code or the whole callback address.
    expect(
      await finish(
        auth.state,
        sharedWorkspaceId,
        `${redirect_uri}?code=fixture-code&state=${auth.oauthState}`,
      ),
    ).toBe("connected");
    expect(challenge).toBe(auth.challenge);
    const listing = await request(root() + "/accounts");
    const body = await listing.text();
    expect(body).not.toMatch(/verified-project|fixture-access|fixture-refresh|operator-secret/u);
    const { accounts, activeAccountId } = JSON.parse(body);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      id: activeAccountId,
      scope: "user",
      email: "owner@example.test",
      plan: "standard",
      status: "active",
      active: true,
      // No turn has read the quota summary yet.
      usage: null,
      models: [{ id: model, label: "Gemini 3 Pro", efforts: [], defaultEffort: null }],
    });
    // The shared account settings: rename, and the "used for new work" switch.
    const accountPath = `${root()}/accounts/${activeAccountId}`;
    expect((await request(accountPath, "PATCH", { label: "Work Gemini" })).status).toBe(200);
    const toggle = (enabled: boolean, expectedVersion: number) =>
      request(`${accountPath}/allocator`, "PATCH", { enabled, expectedVersion });
    const version = accounts[0].allocatorVersion as number;
    const paused = await toggle(false, version);
    expect(paused.status).toBe(200);
    expect(await paused.json()).toMatchObject({ allocatorEnabled: false, changed: true });
    expect((await toggle(true, version)).status).toBe(409);
    expect((await toggle(true, version + 1)).status).toBe(200);
    expect((await (await request(root() + "/accounts")).json()).accounts[0]).toMatchObject({
      label: "Work Gemini",
      allocatorEnabled: true,
      allocatorVersion: version + 2,
    });
    expect(
      (await request(`${root()}/accounts/${crypto.randomUUID()}`, "PATCH", { label: "x" })).status,
    ).toBe(404);
    const [stored] = await shared!
      .admin`select provider_state, ownership, extra_credits_enabled from subscription_connections where id=${activeAccountId}::uuid`;
    expect(stored).toMatchObject({
      ownership: "personal",
      extra_credits_enabled: false,
      provider_state: { modelIds: [model] },
    });
    expect(JSON.stringify(stored)).not.toMatch(
      /verified-project|fixture-access|fixture-refresh|operator-secret/u,
    );
    expect(await ids()).toEqual([model]);
    expect(await clientConfig()).toEqual({ flag: true, models: [model] });
    expect(await clientConfig(false)).toEqual({ flag: undefined, models: [] });
    expect(await ids(sharedWorkspaceId)).toEqual([model]);
    expect(await ids(workspaceId, "user:someone-else")).toEqual([]);
    expect(await funded(model)).toBe(true);
    expect(await funded("antigravity/gemini-3-flash")).toBe(false);
    expect(await funded(model, null)).toBe(false);
    expect(await funded(model, "user:someone-else")).toBe(false);
    // The owner's own new chat in the shared workspace may use the account they
    // turned on there. A scheduled run there never may, so its default is a
    // model the run can use.
    expect(
      await resolveDefaultSessionModel(client!.db, settings, {
        ...context,
        workspaceId: sharedWorkspaceId,
      }),
    ).toMatchObject({ model, source: "subscription" });
    const sharedTask = await scheduledTask(sharedWorkspaceId);
    expect(await resolveScheduledTaskDefaultModel(client!.db, settings, sharedTask)).toMatchObject({
      model: settings.openaiModel,
      source: "deployment",
    });
    expect(await resolveScheduledTaskPreflightModel(client!.db, settings, sharedTask)).toBe(
      settings.openaiModel,
    );
    // A model the person chose is never swapped.
    expect(
      await resolveScheduledTaskPreflightModel(
        client!.db,
        settings,
        await scheduledTask(sharedWorkspaceId, model),
      ),
    ).toBe(model);
    // Saving a schedule that can only fail is refused at once: a new one, one
    // moved to that model, and one turned on with it. Other edits still save.
    const grantFor = (workspace: string): AccessGrant => ({
      accountId,
      workspaceId: workspace,
      subjectId,
      permissions: ["workspace:admin"],
    });
    const save = (
      workspace: string,
      taskModel?: string,
      authorizationSurface: SessionAuthorizationSurface = "http",
    ) =>
      createValidatedScheduledTask({
        settings,
        db: client!.db,
        objectStorage: null,
        grant: grantFor(workspace),
        payload: CreateScheduledTaskRequest.parse({
          name: "Saved by a person",
          schedule: { type: "manual" },
          agentConfig: { prompt: "Check in", ...(taskModel ? { model: taskModel } : {}) },
        }),
        toolsProvided: false,
        authorizationSurface,
      });
    const edit = (existing: Awaited<ReturnType<typeof scheduledTask>>, payload: unknown) =>
      validatedScheduledTaskUpdate({
        settings,
        db: client!.db,
        objectStorage: null,
        grant: grantFor(existing.workspaceId),
        existing,
        payload: UpdateScheduledTaskRequest.parse(payload),
        authorizationSurface: "http",
      });
    const refused = {
      status: 422,
      message:
        "Only a personal account serves this model here, and this automation's runs can't use it. Choose another model.",
    };
    await expect(save(sharedWorkspaceId, model)).rejects.toMatchObject(refused);
    // The same for an agent, whose tool answers with this message.
    await expect(save(sharedWorkspaceId, model, "first_party_mcp")).rejects.toMatchObject(refused);
    const agentChat = await createSession(client!.db, {
      accountId,
      workspaceId: sharedWorkspaceId,
      subjectId,
      initialMessage: "Work",
      resources: [],
      metadata: {},
      model: settings.openaiModel,
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const server = buildOpenGeniMcpServer(
      {
        settings,
        db: client!.db,
        bus: new MemoryEventBus(),
        workflowClient: { syncScheduledTask: async () => undefined },
        objectStorage: null,
      } as unknown as ApiRouteDeps,
      {
        ...grantFor(sharedWorkspaceId),
        permissions: ["scheduled_tasks:manage", "sessions:control"],
        metadata: { sessionId: agentChat.id, firstPartyMcpTools: ["scheduled_tasks_create"] },
      },
    );
    const agent = new Client({ name: "antigravity-routes-test", version: "1" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await agent.connect(clientTransport);
    const agentSaves = (name: string, taskModel?: string) =>
      agent.callTool({
        name: "scheduled_tasks_create",
        arguments: {
          name,
          schedule: { type: "manual" },
          runMode: "new_session_per_run",
          agentConfig: { prompt: "Check in", ...(taskModel ? { model: taskModel } : {}) },
        },
      });
    try {
      // The successful answer is the ordinary receipt, unchanged.
      const saved = await agentSaves("Saved by an agent");
      const [receipt] = (saved.content as Array<{ text: string }>).map(({ text }) =>
        JSON.parse(text),
      );
      expect(saved.isError).toBeUndefined();
      expect(receipt).toEqual({
        receiptVersion: "mcp-mutation-receipt.v1",
        operation: "scheduled_tasks_create",
        committed: true,
        outcome: "created",
        changed: true,
        resource: {
          type: "scheduled_task",
          id: expect.any(String),
          version: expect.any(String),
          state: "active",
        },
        timestamp: expect.any(String),
        idempotency: { status: "not_supported" },
        warnings: [],
        nextAction: { tool: "scheduled_tasks_get", arguments: { id: receipt.resource.id } },
      });
      expect(await agentSaves("Refused for an agent", model)).toMatchObject({
        isError: true,
        content: [{ type: "text", text: refused.message }],
      });
      expect(
        (await listScheduledTasks(client!.db, sharedWorkspaceId)).map((task) => task.name),
      ).not.toContain("Refused for an agent");
    } finally {
      await Promise.all([agent.close(), server.close()]);
    }
    // Saved before this check existed.
    const unusable = await scheduledTask(sharedWorkspaceId, model);
    const usable = await save(sharedWorkspaceId);
    expect(await save(workspaceId, model)).toMatchObject({ agentConfig: { model } });
    await expect(edit(usable, { agentConfigPatch: { model } })).rejects.toMatchObject(refused);
    await expect(
      edit({ ...unusable, status: "paused" }, { status: "active" }),
    ).rejects.toMatchObject(refused);
    expect(await edit(unusable, { name: "Renamed" })).toMatchObject({ name: "Renamed" });
    // In the owner's Personal workspace a task uses the account it froze when
    // it was saved; one saved before the account was connected froze none.
    expect(
      await resolveScheduledTaskDefaultModel(
        client!.db,
        settings,
        await scheduledTask(workspaceId),
      ),
    ).toMatchObject({ model, source: "subscription" });
    expect(
      await resolveScheduledTaskDefaultModel(client!.db, settings, savedBeforeConnecting),
    ).toMatchObject({ model: settings.openaiModel, source: "deployment" });
    const listed = await request(`/v1/workspaces/${workspaceId}/own-resources`);
    expect(listed.status).toBe(200);
    expect(await listed.text()).toContain(activeAccountId);
    const disabled = await routes(false)(`/v1/workspaces/${workspaceId}/own-resources`);
    expect(disabled.status).toBe(200);
    expect(await disabled.text()).not.toContain(activeAccountId);
    // Turning the feature off hides a saved choice without destroying it,
    // even when the owner resets all visible accounts to automatic.
    const session = await withSessionRlsActorContext({ subjectId }, () =>
      createSession(client!.db, {
        ...context,
        createdBy: { kind: "subject", subjectId },
        createdByContext: {},
        model,
        initialMessage: "Account choice",
        metadata: {},
        resources: [],
        sandboxBackend: "none",
        reasoningEffort: "medium",
        latencyMode: "standard",
        visibility: "user_private",
      }),
    );
    const path = `/v1/workspaces/${workspaceId}/sessions/${session.id}/model-account`;
    const pin = { connectionId: activeAccountId, provider: "antigravity" };
    const off = routes(false);
    expect((await request(path, "PUT", pin)).status).toBe(200);
    expect(await (await request(path)).json()).toMatchObject({
      binding: { ...pin, choice: "explicit" },
    });
    expect(await (await off(path)).json()).toMatchObject({
      binding: null,
      bindings: [],
      accounts: [],
      serving: null,
    });
    expect((await off(path, "PUT", { connectionId: activeAccountId })).status).toBe(404);
    expect((await off(path, "PUT", { ...pin, connectionId: null })).status).toBe(404);
    expect(await (await off(path, "PUT", { connectionId: null })).json()).toMatchObject({
      changed: false,
    });
    expect(await (await request(path)).json()).toMatchObject({
      binding: { ...pin, choice: "explicit" },
    });
    expect(await (await request(path, "PUT", { connectionId: null })).json()).toMatchObject({
      changed: true,
    });
    const stale = await start(workspaceId, activeAccountId);
    googleSubject = "another-user";
    expect(await finish(stale.state)).toBe("failed");
    googleSubject = "google-user-id";
    const reconnect = await start(workspaceId, activeAccountId);
    expect(await finish(reconnect.state)).toBe("connected");
    expect(await finish(stale.state)).toBe("failed");
    expect((await (await request(root() + "/accounts")).json()).accounts).toHaveLength(1);
    expect((await request(`${root()}/accounts/${activeAccountId}`, "DELETE")).status).toBe(200);
    expect(await ids()).toEqual([]);
    expect(await funded(model)).toBe(false);
  });

  test("an agent acting as the owner manages their accounts; signing in stays with the owner", async () => {
    googleSubject = "google-user-id";
    const { state } = await start();
    const connected = await routes()(`${root()}/connect/complete`, "POST", {
      connectToken: state,
      code: "fixture-code",
    });
    expect(await connected.json()).toEqual({ outcome: "connected" });

    const app = api();
    type Access = Extract<OrganizationMcpCaller, { kind: "person" }>["access"];
    const full: Access = {
      preset: "full",
      permissions: organizationAccessPresetPermissions("full"),
      workspaceScope: { kind: "all" },
    };
    const asAgentOf =
      (subject: string, access = full) =>
      async (id: string, pathParameters: Record<string, string> = {}, body?: unknown) => {
        const result = await callOrganizationAction(
          {
            caller: { kind: "person", accountId, subjectId: subject, access },
            origin,
            dispatch: async (request) => await app.fetch(request),
          },
          {
            id,
            pathParameters: { workspaceId, ...pathParameters },
            query: {},
            ...(body ? { body: body as Record<string, unknown> } : {}),
          },
        );
        return (result.content[0] as { text: string }).text;
      };
    const agent = asAgentOf(subjectId);
    const accounts = async () =>
      (await (await routes()(`${root()}/accounts`)).json()).accounts as {
        id: string;
        label: string;
        allocatorEnabled: boolean;
        allocatorVersion: number;
      }[];
    const [account] = await accounts();
    const at = { accountId: account!.id };
    expect(await agent("listAntigravityAccounts")).toContain(account!.id);
    // Also from a shared workspace the owner is in, as in the browser.
    expect(await agent("listAntigravityAccounts", { workspaceId: sharedWorkspaceId })).toContain(
      account!.id,
    );

    // A colleague with the same role elsewhere in the organization: not theirs.
    const colleagueId = `antigravity-${crypto.randomUUID()}`;
    const colleague = `user:${colleagueId}`;
    const colleagueEmail = `${colleagueId}@example.test`;
    await shared!.admin`insert into auth_users (id,name,email,email_verified)
      values (${colleagueId},'Colleague',${colleagueEmail},true)`;
    await shared!.admin.begin(async (tx) => {
      const [own] = await tx<{ id: string }[]>`insert into workspaces (account_id,name)
        values (${accountId}::uuid,'Colleague') returning id::text as id`;
      await tx`insert into workspace_inference_controls (account_id,workspace_id)
        values (${accountId}::uuid,${own!.id}::uuid) on conflict do nothing`;
      await tx`set local session_replication_role = replica`;
      await tx`insert into organization_memberships (account_id,subject_id,role,status,personal_workspace_id)
        values (${accountId}::uuid,${colleague},'member','active',${own!.id}::uuid)`;
      await tx`insert into workspace_memberships (account_id,workspace_id,subject_id,role,permissions)
        values (${accountId}::uuid,${sharedWorkspaceId}::uuid,${colleague},'member','["workspace:read","connections:write"]'::jsonb)`;
    });
    const other = asAgentOf(colleague);
    const there = { ...at, workspaceId: sharedWorkspaceId };
    expect(await other("listAntigravityAccounts", { workspaceId: sharedWorkspaceId })).toContain(
      '"accounts":[]',
    );
    expect(await other("disconnectAntigravityAccount", there)).toContain(
      "Antigravity account not found",
    );
    expect(await other("renameAntigravityAccount", there, { label: "Mine" })).toContain(
      "Antigravity account not found",
    );

    // An agent the owner limited: to reading, and to a workspace that isn't
    // the Personal one where the account is kept.
    const reader = asAgentOf(subjectId, {
      preset: "custom",
      permissions: ["account:read", "workspace:read", "connections:read"],
      workspaceScope: { kind: "all" },
    } as Access);
    expect(await reader("disconnectAntigravityAccount", at)).toContain("read only");
    const elsewhere = asAgentOf(subjectId, {
      ...full,
      workspaceScope: { kind: "selected", workspaceIds: [sharedWorkspaceId] },
    });
    expect(await elsewhere("disconnectAntigravityAccount", there)).not.toContain('"ok":true');
    expect(await accounts()).toHaveLength(1);

    // Signing in is the owner's, whoever asks.
    for (const id of ["antigravityConnectStart", "antigravityConnectComplete"])
      expect(await agent(id, {}, { connectToken: state, code: "fixture-code" })).toContain(
        "isn't available to connected agents",
      );

    await agent("renameAntigravityAccount", at, { label: "Renamed by an agent" });
    await agent("setAntigravityAccountAllocator", at, {
      enabled: false,
      expectedVersion: account!.allocatorVersion,
    });
    expect(await accounts()).toMatchObject([
      { label: "Renamed by an agent", allocatorEnabled: false },
    ]);
    expect(await agent("disconnectAntigravityAccount", at)).toContain('"ok":true');
    expect(await accounts()).toEqual([]);
  });
});
