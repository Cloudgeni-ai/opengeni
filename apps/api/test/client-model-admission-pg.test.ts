import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import * as codex from "@opengeni/codex";
import postgres from "postgres";
import { z } from "zod";
import { configuredModels, withCodexCatalogProvider } from "@opengeni/config";
import { ClientConfig, signDelegatedAccessToken, type AccessGrant } from "@opengeni/contracts";
import {
  allWorkspacePermissions,
  bootstrapWorkspace,
  createConnection,
  createDb,
  createWorkspaceProviderCustomModel,
  getModelConnectionAccess,
  getBillingBalance,
  encryptEnvironmentValue,
  updateModelConnectionAccess,
  upsertWorkspaceModelPolicy,
  withBillingOriginOverride,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";

const SECRET = "client-model-admission-parity-test-secret";
let shared: SharedTestDatabase | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  const adminUrl = process.env.OPENGENI_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_TEST_POSTGRES_APP_URL;
  if (adminUrl || appUrl) {
    if (!adminUrl || !appUrl) throw new Error("Both test PostgreSQL URLs are required");
    const admin = postgres(adminUrl, { max: 4 });
    shared = { admin, adminUrl, appUrl, release: async () => await admin.end() };
  } else {
    shared = await acquireSharedTestDatabase("client-model-admission");
  }
  if (!shared && process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
    throw new Error("Client model admission parity tests require real PostgreSQL");
  }
  if (shared) client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

async function fixture(
  overrides: Parameters<typeof testSettings>[0] = {},
  billingOrigin: "app" | "api" = "app",
) {
  if (!client || !shared) throw new Error("PostgreSQL fixture unavailable");
  const context = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test:client-model-admission",
    accountExternalId: crypto.randomUUID(),
    accountName: "Client model admission",
    workspaceExternalSource: "test:client-model-admission",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Client model admission",
    subjectId: `user:client-model-${crypto.randomUUID()}`,
  });
  const grant = context.workspaceGrants[0]!;
  const [personal] = await shared.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal') returning id`;
  await shared.admin`
    insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
    values (${grant.accountId}, ${grant.subjectId}, 'owner', 'active', ${personal!.id})`;
  const app = createApp({
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret: SECRET,
      codexSubscriptionEnabled: true,
      sandboxBackend: "none",
      ...overrides,
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      wakeSessionWorkflow: async () => undefined,
      requestSessionWorkflowWakeDispatch: async () => undefined,
      syncScheduledTask: async () => undefined,
    } as never,
    managedAuth: null,
  });
  async function request(
    path: string,
    body?: unknown,
    actor: AccessGrant = grant,
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
  ): Promise<Response> {
    const token = await signDelegatedAccessToken(SECRET, {
      ...actor,
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1_000) + 3_600,
    });
    return withBillingOriginOverride(billingOrigin, () =>
      app.request(path, {
        method: method ?? (body === undefined ? "GET" : "POST"),
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  }
  async function config(actor: AccessGrant = grant) {
    const response = await request(
      `/v1/config/client?workspaceId=${grant.workspaceId}`,
      undefined,
      actor,
    );
    expect(response.status).toBe(200);
    const clientConfig = ClientConfig.parse(await response.json());
    if (clientConfig.models.length > 0) {
      expect(clientConfig.allowedModels).toEqual(clientConfig.models.map((model) => model.id));
      expect(clientConfig.legacyModelFallback).toBeUndefined();
    } else {
      expect(clientConfig.allowedModels).toEqual([clientConfig.legacyModelFallback!.id]);
      expect(clientConfig.legacyModelFallback!.availability).toMatchObject({
        status: "unavailable",
        selectable: false,
      });
    }
    return clientConfig;
  }
  async function parity(rejected: string[] = []) {
    const current = await config();
    for (const { id: model } of current.models) {
      const response = await request(`/v1/workspaces/${grant.workspaceId}/sessions`, {
        model,
        initialMessage: "Test model selection",
        visibility: "workspace",
        tools: [],
      });
      if (response.status !== 202) {
        throw new Error(`Expected creatable model ${model}: ${await response.text()}`);
      }
      expect(response.status).toBe(202);
      expect((await response.json()).model).toBe(model);
    }
    for (const model of rejected) {
      expect(current.models.map((entry) => entry.id)).not.toContain(model);
      const response = await request(`/v1/workspaces/${grant.workspaceId}/sessions`, {
        model,
        initialMessage: "Test model selection",
        visibility: "workspace",
        tools: [],
      });
      expect(response.status).toBe(422);
    }
    return current;
  }
  return { grant, request, config, parity };
}

/**
 * A connected Codex subscription after the drained cutover (0680 seeds every
 * organization enabled on the shared core): an organization-scoped shared
 * core connection. The legacy Codex tables are frozen and never read.
 */
async function connectCoreCodex(
  grant: AccessGrant,
  options: {
    credentialEncrypted?: string;
    expiresAt?: Date | null;
    allowedModelIds?: string[] | null;
  } = {},
): Promise<string> {
  const [row] = await shared!.admin<{ id: string }[]>`
    insert into subscription_connections (
      account_id, provider, kind, credential_encrypted, ownership, scope_kind,
      provider_account_id, plan_type, provider_state, expires_at, last_refresh_at,
      allowed_model_ids
    ) values (
      ${grant.accountId}::uuid, 'codex', 'subscription',
      ${options.credentialEncrypted ?? "metadata-only-fake-secret"}, 'shared', 'organization',
      ${crypto.randomUUID()}, 'pro', ${shared!.admin.json({ isFedramp: false })}::jsonb,
      ${options.expiresAt?.toISOString() ?? null}::timestamptz, now(),
      ${options.allowedModelIds ?? null}::text[]
    ) returning id::text as id`;
  return row!.id;
}

test("PG: disconnected Codex is never advertised or freshly creatable", async () => {
  if (!client) return;
  const f = await fixture();
  const config = await f.parity(["codex/gpt-6-sol", "codex/invented-model"]);
  expect(config.allowedModels.length).toBeGreaterThan(0);
  expect(config.allowedModels.some((id) => id.startsWith("codex/"))).toBe(false);
  const implicit = await f.request("/v1/config/client");
  expect(ClientConfig.parse(await implicit.json()).allowedModels).toEqual(config.allowedModels);
  const readOnly = { ...f.grant, permissions: ["workspace:read"] as AccessGrant["permissions"] };
  const readOnlyConfig = await f.config(readOnly);
  expect(readOnlyConfig.models).toEqual([]);
  expect(readOnlyConfig.legacyModelFallback?.availability.reason).toBe("policy_blocked");
}, 180_000);

test("review: advertised default is also selected by an omitted model create", async () => {
  if (!client) throw new Error("Real PostgreSQL required");
  const f = await fixture({
    openaiModel: "codex/gpt-6-sol",
    openaiAllowedModels: "gpt-5.6-sol",
  });
  const config = await f.config();
  expect(config.defaultModel).toBe("gpt-5.6-sol");
  const response = await f.request(`/v1/workspaces/${f.grant.workspaceId}/sessions`, {
    initialMessage: "Use the default model",
    visibility: "workspace",
    tools: [],
  });
  expect(response.status).toBe(202);
  const created = await response.json();
  expect(created.model).toBe(config.defaultModel);
  expect(created.reasoningEffort).toBe(config.defaultReasoningEffort);
}, 180_000);

test("PG: policy fallback advertises the exact omitted-create model and reasoning", async () => {
  if (!client) return;
  const f = await fixture({ openaiModel: "gpt-5.6-sol", openaiReasoningEffort: "low" });
  await upsertWorkspaceModelPolicy(client.db, {
    accountId: f.grant.accountId,
    workspaceId: f.grant.workspaceId,
    allowedProviders: null,
    allowedModels: ["gpt-5.6-luna"],
  });
  const result = await f.config();
  expect(result.defaultModel).toBe("gpt-5.6-luna");
  const response = await f.request(`/v1/workspaces/${f.grant.workspaceId}/sessions`, {
    initialMessage: "Use the policy fallback",
    visibility: "workspace",
    tools: [],
  });
  expect(response.status).toBe(202);
  const created = await response.json();
  expect(created.model).toBe(result.defaultModel);
  expect(created.reasoningEffort).toBe(result.defaultReasoningEffort);
}, 180_000);

test("PG: fallback reasoning comes from the admitted model, not the blocked deployment", async () => {
  if (!client) return;
  const capabilities = configuredModels(testSettings())[0]!.capabilities;
  const f = await fixture({
    openaiReasoningEffort: "low",
    modelProvidersJson: JSON.stringify([
      {
        id: "reasoning-fixture",
        kind: "anonymous",
        baseUrl: "https://reasoning.example.test/v1",
        models: [
          {
            id: "reasoning-fixture/model",
            capabilities: {
              ...capabilities,
              reasoning: { ...capabilities.reasoning, defaultEffort: "high" },
            },
          },
        ],
      },
    ]),
  });
  await upsertWorkspaceModelPolicy(client.db, {
    accountId: f.grant.accountId,
    workspaceId: f.grant.workspaceId,
    allowedProviders: ["reasoning-fixture"],
    allowedModels: null,
  });
  const result = await f.config();
  expect(result.defaultModel).toBe("reasoning-fixture/model");
  expect(result.defaultReasoningEffort).toBe("high");
  const response = await f.request(`/v1/workspaces/${f.grant.workspaceId}/sessions`, {
    initialMessage: "Use the fallback reasoning",
    visibility: "workspace",
    tools: [],
  });
  expect(response.status).toBe(202);
  const created = await response.json();
  expect(created.model).toBe(result.defaultModel);
  expect(created.reasoningEffort).toBe(result.defaultReasoningEffort);
}, 180_000);

test("PG: ready Codex model permissions and workspace policy affect list and create identically", async () => {
  if (!client || !shared) return;
  const f = await fixture();
  // The connection's model allowlist (the core has no access-policy writer yet).
  await connectCoreCodex(f.grant, { allowedModelIds: ["codex/gpt-6-sol"] });
  expect((await f.parity(["codex/gpt-6-astra", "codex/invented-model"])).allowedModels).toContain(
    "codex/gpt-6-sol",
  );
  await upsertWorkspaceModelPolicy(client.db, {
    accountId: f.grant.accountId,
    workspaceId: f.grant.workspaceId,
    allowedProviders: ["openai"],
    allowedModels: ["gpt-5.6-sol"],
  });
  expect((await f.parity(["codex/gpt-6-sol", "gpt-5.6-luna"])).allowedModels).toEqual([
    "gpt-5.6-sol",
  ]);
}, 180_000);

test("PG: API client config excludes connected subscriptions and rejects an explicit selection", async () => {
  if (!client || !shared) return;
  const f = await fixture({}, "api");
  await connectCoreCodex(f.grant, { allowedModelIds: ["codex/gpt-6-sol"] });
  const config = await f.config();
  expect(config.models.some(({ id }) => id.startsWith("codex/"))).toBe(false);
  expect(config.allowedModels).not.toContain("codex/gpt-6-sol");
  expect(config.defaultModel.startsWith("codex/")).toBe(false);
  const response = await f.request(`/v1/workspaces/${f.grant.workspaceId}/sessions`, {
    model: "codex/gpt-6-sol",
    initialMessage: "Test API subscription selection",
    visibility: "workspace",
    tools: [],
  });
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({
    error: { code: "forbidden", details: { code: "subscription_api_unavailable" } },
  });
}, 180_000);

test("PG: with the operator opt-in, API client config lists connected subscriptions and creates on one", async () => {
  if (!client || !shared) return;
  const f = await fixture({ apiConnectedSubscriptionsEnabled: true }, "api");
  await connectCoreCodex(f.grant, { allowedModelIds: ["codex/gpt-6-sol"] });
  const config = await f.config();
  expect(config.allowedModels).toContain("codex/gpt-6-sol");
  const response = await f.request(`/v1/workspaces/${f.grant.workspaceId}/sessions`, {
    model: "codex/gpt-6-sol",
    initialMessage: "Test API subscription selection",
    visibility: "workspace",
    tools: [],
  });
  expect(response.status).toBe(202);
  expect((await response.json()).model).toBe("codex/gpt-6-sol");
}, 180_000);

test("PG: a workspace's own list only narrows its organization's, in list, create and settings", async () => {
  if (!client || !shared) return;
  const f = await fixture();
  await connectCoreCodex(f.grant);
  const organizationModels = ["gpt-5.6-sol", "codex/gpt-6-sol"];
  await shared.admin`
    insert into organization_model_defaults (account_id, allowed_models)
    values (${f.grant.accountId}::uuid, ${organizationModels}::text[])`;
  // Listing a model the organization doesn't allow doesn't let it run here.
  await upsertWorkspaceModelPolicy(client.db, {
    accountId: f.grant.accountId,
    workspaceId: f.grant.workspaceId,
    allowedProviders: null,
    allowedModels: ["gpt-5.6-sol", "gpt-5.6-luna"],
  });
  expect((await f.parity(["gpt-5.6-luna", "codex/gpt-6-sol"])).allowedModels).toEqual([
    "gpt-5.6-sol",
  ]);
  // Allowing every model allows exactly what the organization allows.
  await upsertWorkspaceModelPolicy(client.db, {
    accountId: f.grant.accountId,
    workspaceId: f.grant.workspaceId,
    allowedProviders: null,
    allowedModels: null,
  });
  expect((await f.parity(["gpt-5.6-luna"])).allowedModels.toSorted()).toEqual(
    organizationModels.toSorted(),
  );
  // Settings read the workspace's own list back as saved, and the catalog
  // says per model where the organization rules one out.
  const policy = await f.request(`/v1/workspaces/${f.grant.workspaceId}/model-policy`);
  expect(await policy.json()).toMatchObject({
    allowedProviders: null,
    allowedModels: null,
    source: "workspace",
    organization: { allowedProviders: null, allowedModels: organizationModels },
  });
  const catalog = (await (
    await f.request(`/v1/workspaces/${f.grant.workspaceId}/model-catalog`)
  ).json()) as { models: { id: string; policyAllowed?: boolean; organizationAllowed?: boolean }[] };
  const byId = new Map(catalog.models.map((model) => [model.id, model]));
  expect(byId.get("gpt-5.6-luna")).toMatchObject({
    policyAllowed: false,
    organizationAllowed: false,
  });
  expect(byId.get("gpt-5.6-sol")).toMatchObject({
    policyAllowed: true,
    organizationAllowed: true,
  });
}, 180_000);

test("PG: an explicit Codex draft creates with zero credits without refreshing its near-expiry token", async () => {
  if (!client || !shared) return;
  const encryptionKey = Buffer.alloc(32, 82);
  const f = await fixture({
    usageLimitsMode: "managed",
    environmentsEncryptionKey: encryptionKey.toString("base64"),
  });
  expect((await getBillingBalance(client.db, f.grant.accountId)).balanceMicros).toBe(0);
  const connectionId = await connectCoreCodex(f.grant, {
    credentialEncrypted: encryptEnvironmentValue(
      encryptionKey,
      JSON.stringify({
        access_token: "synthetic-access-token",
        refresh_token: "synthetic-refresh-token",
        id_token: "synthetic-id-token",
      }),
    ),
    expiresAt: new Date(Date.now() + 60_000),
  });
  const refresh = spyOn(codex, "refreshCodexToken").mockRejectedValue(
    new codex.CodexReloginRequired("Synthetic refresh tokens are not provider credentials"),
  );
  const models = spyOn(codex, "fetchCodexModels").mockResolvedValue({
    ok: false,
    status: 503,
    slugs: [],
  });
  try {
    const draft = {
      expectedRevision: 0,
      text: "Use the chosen subscription without Opengeni credits",
      resources: [],
      tools: [],
      toolsProvided: true,
      model: "codex/gpt-6-sol",
      modelProvided: true,
      reasoningEffort: "xhigh",
      latencyMode: "standard",
      options: { visibility: "workspace" },
    };
    const savedResponse = await f.request(
      `/v1/workspaces/${f.grant.workspaceId}/new-session-draft`,
      draft,
      f.grant,
      "PUT",
    );
    expect(savedResponse.status).toBe(200);
    const saved = await savedResponse.json();
    const response = await f.request(`/v1/workspaces/${f.grant.workspaceId}/sessions`, {
      initialMessage: draft.text,
      resources: draft.resources,
      tools: draft.tools,
      model: draft.model,
      reasoningEffort: draft.reasoningEffort,
      latencyMode: draft.latencyMode,
      visibility: "workspace",
      expectedNewSessionDraftRevision: saved.revision,
      idempotencyKey: crypto.randomUUID(),
    });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({
      model: "codex/gpt-6-sol",
      reasoningEffort: "xhigh",
    });
    expect(refresh).not.toHaveBeenCalled();
    expect(models).not.toHaveBeenCalled();
    const [connection] = await shared.admin<{ status: string; refresh_generation: string }[]>`
      select status, refresh_generation::text as refresh_generation
      from subscription_connections where id = ${connectionId}::uuid`;
    expect(connection).toEqual({ status: "active", refresh_generation: "1" });
  } finally {
    refresh.mockRestore();
    models.mockRestore();
  }
}, 180_000);

test("PG: workspace Claude custom models use the same readiness and model permissions", async () => {
  if (!client || !shared) return;
  const f = await fixture();
  const connection = await createConnection(client.db, {
    accountId: f.grant.accountId,
    workspaceId: f.grant.workspaceId,
    subjectId: null,
    providerDomain: "api.anthropic.com",
    kind: "api_key",
    credentialEncrypted: "metadata-only-fake-secret",
    metadata: { credentialRole: "anthropic" },
    createdBySubjectId: f.grant.subjectId,
  });
  const custom = await createWorkspaceProviderCustomModel(client.db, {
    accountId: f.grant.accountId,
    workspaceId: f.grant.workspaceId,
    providerKind: "anthropic",
    upstreamModelId: "claude-fixture-model",
    label: "Fixture Claude",
    operationId: crypto.randomUUID(),
    requestHash: "a".repeat(64),
    createdBySubjectId: f.grant.subjectId,
  });
  expect(custom).not.toBeNull();
  expect((await f.parity()).allowedModels).toContain("workspace-anthropic/claude-fixture-model");
  const claudeTarget = { ...f.grant, kind: "anthropic" as const, connectionId: connection.id };
  const claudeAccess = await getModelConnectionAccess(client.db, claudeTarget);
  expect(claudeAccess).not.toBeNull();
  expect(
    await updateModelConnectionAccess(client.db, claudeTarget, {
      ...claudeAccess!,
      allowedModels: [],
    }),
  ).not.toBeNull();
  await f.parity(["workspace-anthropic/claude-fixture-model"]);
}, 180_000);

test("PG: no usable model yields empty lists, not a fabricated selectable default", async () => {
  if (!client) return;
  const f = await fixture({ openaiApiKey: undefined });
  const result = await f.parity(["gpt-5.6-sol", "codex/gpt-6-sol"]);
  expect(result.models).toEqual([]);
  expect(result.allowedModels).toHaveLength(1);
  expect(result.legacyModelFallback?.availability.reason).toBe("missing_credential");
  const legacyParser = ClientConfig.omit({ legacyModelFallback: true }).extend({
    allowedModels: z.array(z.string()).min(1),
  });
  expect(legacyParser.safeParse(result).success).toBe(true);
  const readOnly = { ...f.grant, permissions: ["workspace:read"] as AccessGrant["permissions"] };
  expect((await f.config(readOnly)).models).toEqual([]);
}, 180_000);

test("PG: workspace selector never borrows another caller's authority", async () => {
  if (!client) return;
  const f = await fixture();
  const other = await fixture();
  const forbidden = await f.request(
    `/v1/config/client?workspaceId=${other.grant.workspaceId}`,
    undefined,
    { ...f.grant, permissions: allWorkspacePermissions },
  );
  expect(forbidden.status).toBe(403);
}, 180_000);

test("PG: database catalog changes and retired Codex definitions apply to both list and create", async () => {
  if (!client || !shared) return;
  const capabilities = configuredModels(
    withCodexCatalogProvider(testSettings({ codexSubscriptionEnabled: true })),
  ).find((model) => model.id === "codex/gpt-6-sol")!.capabilities;
  const baseDocument = {
    schemaVersion: 1,
    defaultModel: "gpt-5.6-sol",
    builtInModels: ["gpt-5.6-sol"],
    codexModels: [
      { id: "codex/fixture-hot-model", upstreamModelId: "fixture-hot-model", capabilities },
    ],
  };
  // The integration database is an isolated test fixture, never a deployment.
  const prior = await shared.admin<{ document: unknown; version: number; updated_at: Date }[]>`
    select document, version, updated_at from deployment_model_catalog where singleton = true`;
  try {
    await shared.admin`
      insert into deployment_model_catalog (singleton, document)
      values (true, ${shared.admin.json(baseDocument)})
      on conflict (singleton) do update set document = excluded.document, version = deployment_model_catalog.version + 1`;
    const f = await fixture({ modelCatalogSource: "database" });
    await f.parity(["codex/fixture-hot-model", "codex/gpt-6-sol", "gpt-5.6-luna"]);
    await connectCoreCodex(f.grant);
    expect((await f.parity(["codex/gpt-6-sol"])).allowedModels).toContain(
      "codex/fixture-hot-model",
    );
    const retiredDocument = {
      ...baseDocument,
      codexModels: baseDocument.codexModels.map((model) => ({ ...model, retired: true })),
    };
    await shared.admin`
      update deployment_model_catalog set document = ${shared.admin.json(retiredDocument)}, version = version + 1
      where singleton = true`;
    expect((await f.parity(["codex/fixture-hot-model"])).allowedModels).toEqual(["gpt-5.6-sol"]);
  } finally {
    if (prior[0]) {
      await shared.admin`
        update deployment_model_catalog set document = ${shared.admin.json(prior[0].document as never)},
        version = ${prior[0].version}, updated_at = ${prior[0].updated_at} where singleton = true`;
    } else {
      await shared.admin`delete from deployment_model_catalog where singleton = true`;
    }
  }
}, 180_000);

test("PG: a model list allows a declared newer version only where its owner includes newer versions", async () => {
  if (!client || !shared) return;
  const capabilities = configuredModels(
    withCodexCatalogProvider(testSettings({ codexSubscriptionEnabled: true })),
  ).find((model) => model.id === "codex/gpt-6-sol")!.capabilities;
  const older = "codex/fixture-sol-1";
  const newer = "codex/fixture-sol-2";
  const document = {
    schemaVersion: 1,
    defaultModel: "gpt-5.6-sol",
    builtInModels: ["gpt-5.6-sol"],
    codexModels: [
      { id: older, upstreamModelId: "fixture-sol-1", capabilities },
      { id: newer, upstreamModelId: "fixture-sol-2", capabilities, supersedes: older },
    ],
  };
  // The integration database is an isolated test fixture, never a deployment.
  const prior = await shared.admin<{ document: unknown; version: number; updated_at: Date }[]>`
    select document, version, updated_at from deployment_model_catalog where singleton = true`;
  try {
    await shared.admin`
      insert into deployment_model_catalog (singleton, document)
      values (true, ${shared.admin.json(document)})
      on conflict (singleton) do update set document = excluded.document, version = deployment_model_catalog.version + 1`;
    const f = await fixture({ modelCatalogSource: "database" });
    await connectCoreCodex(f.grant);
    const policyPath = `/v1/workspaces/${f.grant.workspaceId}/model-policy`;
    const catalogModel = async (id: string) =>
      (
        (await (await f.request(`/v1/workspaces/${f.grant.workspaceId}/model-catalog`)).json()) as {
          models: { id: string; policyAllowed?: boolean; newerVersionOf?: string[] }[];
        }
      ).models.find((model) => model.id === id);
    const put = async (body: Record<string, unknown>) => {
      const response = await f.request(
        policyPath,
        { allowedProviders: null, ...body },
        f.grant,
        "PUT",
      );
      expect(response.status).toBe(200);
      return await response.json();
    };

    // An exact list keeps its exact meaning: the newer model stays blocked.
    expect(await put({ allowedModels: [older] })).toMatchObject({
      allowedModels: [older],
      includeNewerModels: false,
    });
    expect((await f.parity([newer])).allowedModels).toEqual([older]);
    expect(await catalogModel(newer)).toMatchObject({
      policyAllowed: false,
      newerVersionOf: [older],
    });

    // Its owner includes newer versions: the declared newer model is allowed.
    expect(await put({ allowedModels: [older], includeNewerModels: true })).toMatchObject({
      includeNewerModels: true,
    });
    expect((await f.parity()).allowedModels.toSorted()).toEqual([older, newer].toSorted());
    // A client that predates the switch keeps it as saved.
    expect(await put({ allowedModels: [older] })).toMatchObject({ includeNewerModels: true });
    expect(await catalogModel(newer)).toMatchObject({ policyAllowed: true });
    // Allowing every model clears it, so a list saved later by such a client
    // starts exact rather than bringing the old choice back.
    expect(await put({ allowedModels: null })).toMatchObject({ includeNewerModels: false });
    expect(await put({ allowedModels: [older] })).toMatchObject({ includeNewerModels: false });
    expect((await f.parity([newer])).allowedModels).toEqual([older]);

    // An organization that includes newer versions doesn't widen a workspace
    // list that doesn't: each list is read with its own switch.
    await shared.admin`
      insert into organization_model_defaults (account_id, allowed_models, include_newer_models)
      values (${f.grant.accountId}::uuid, ${[older]}::text[], true)`;
    await put({ allowedModels: [older], includeNewerModels: false });
    expect((await f.parity([newer])).allowedModels).toEqual([older]);
    expect(await (await f.request(policyPath)).json()).toMatchObject({
      source: "workspace",
      includeNewerModels: false,
      organization: { allowedModels: [older], includeNewerModels: true },
    });
    // Following the organization's list follows its switch too.
    await put({ allowedModels: null, includeNewerModels: false });
    expect((await f.parity()).allowedModels.toSorted()).toEqual([older, newer].toSorted());
  } finally {
    if (prior[0]) {
      await shared.admin`
        update deployment_model_catalog set document = ${shared.admin.json(prior[0].document as never)},
        version = ${prior[0].version}, updated_at = ${prior[0].updated_at} where singleton = true`;
    } else {
      await shared.admin`delete from deployment_model_catalog where singleton = true`;
    }
  }
}, 180_000);

test.each([
  {
    name: "Azure AD",
    settings: {
      openaiProvider: "azure" as const,
      azureOpenaiBaseUrl: "https://fixture.openai.azure.com/openai/v1",
      azureOpenaiApiKey: undefined,
      azureOpenaiAdToken: "fixture-bearer-never-executed",
    },
  },
  {
    name: "managed identity",
    settings: {
      openaiProvider: "azure" as const,
      azureOpenaiBaseUrl: "https://fixture.openai.azure.com/openai/v1",
      azureOpenaiApiKey: undefined,
      azureOpenaiAdToken: undefined,
      azureOpenaiAuthMode: "managed_identity" as const,
    },
  },
  {
    // #7698: Bedrock as the only provider, AWS identity from the pod.
    name: "Amazon Bedrock IAM",
    settings: {
      openaiApiKey: undefined,
      bedrockRegion: "eu-west-1",
      bedrockModelDiscovery: false,
      bedrockModels: "eu.anthropic.claude-sonnet-5-5,eu.anthropic.claude-opus-5-5",
      openaiModel: "bedrock/eu.anthropic.claude-sonnet-5-5",
      openaiAllowedModels:
        "bedrock/eu.anthropic.claude-sonnet-5-5,bedrock/eu.anthropic.claude-opus-5-5",
    },
  },
])(
  "PG: $name deployment identity models are listed, selectable and creatable",
  async (scenario) => {
    if (!client) return;
    const f = await fixture(scenario.settings);
    const result = await f.parity(["codex/gpt-6-sol"]);
    expect(result.allowedModels.length).toBeGreaterThan(0);
    const response = await f.request(`/v1/workspaces/${f.grant.workspaceId}/model-catalog`);
    expect(response.status).toBe(200);
    const catalog = (await response.json()) as {
      models: { id: string; credentialReadiness: unknown; availability: unknown }[];
    };
    for (const model of result.models) {
      expect(model.availability).toMatchObject({ selectable: true, reason: null });
      const row = catalog.models.find((entry) => entry.id === model.id)!;
      expect(row.credentialReadiness).toEqual({
        status: "ready",
        reason: null,
        basis: "configuration",
        checkedAt: null,
      });
      expect(row.availability).toMatchObject({ selectable: true, reason: null });
    }
    if (scenario.name === "Amazon Bedrock IAM")
      expect(result.models.map((model) => model.id)).toEqual([
        "bedrock/eu.anthropic.claude-sonnet-5-5",
        "bedrock/eu.anthropic.claude-opus-5-5",
      ]);
  },
  180_000,
);

test("PG: provider_unhealthy xAI model remains listed and creatable with unavailable status", async () => {
  if (!client) return;
  const f = await fixture({
    modelProvidersJson: JSON.stringify([
      {
        id: "xai",
        apiKey: "fixture-key-never-executed",
        baseUrl: "https://api.x.ai/v1",
        models: [{ id: "xai/grok-4.5" }],
      },
    ]),
  });
  const result = await f.parity();
  expect(result.allowedModels).toContain("xai/grok-4.5");
  expect(result.models.find((model) => model.id === "xai/grok-4.5")?.availability).toEqual({
    status: "unavailable",
    selectable: false,
    reason: "provider_unhealthy",
    checkedAt: null,
  });
}, 180_000);

test("PG: turning Opengeni credits off blocks every credit model but keeps subscriptions and workspace keys", async () => {
  if (!client || !shared) return;
  // The switch only governs where credits are billed (Stripe or managed usage limits).
  const f = await fixture({ usageLimitsMode: "managed" });
  await connectCoreCodex(f.grant);
  await createConnection(client.db, {
    accountId: f.grant.accountId,
    workspaceId: f.grant.workspaceId,
    subjectId: null,
    providerDomain: "api.anthropic.com",
    kind: "api_key",
    credentialEncrypted: "metadata-only-fake-secret",
    metadata: { credentialRole: "anthropic" },
    createdBySubjectId: f.grant.subjectId,
  });
  await createWorkspaceProviderCustomModel(client.db, {
    accountId: f.grant.accountId,
    workspaceId: f.grant.workspaceId,
    providerKind: "anthropic",
    upstreamModelId: "claude-fixture-model",
    label: "Fixture Claude",
    operationId: crypto.randomUUID(),
    requestHash: "b".repeat(64),
    createdBySubjectId: f.grant.subjectId,
  });
  const before = await f.config();
  const creditModels = before.models
    .filter((model) => model.cost === "credits")
    .map((model) => model.id);
  expect(creditModels.length).toBeGreaterThan(0);

  const policyPath = `/v1/workspaces/${f.grant.workspaceId}/model-policy`;
  const settingsPath = `/v1/workspaces/${f.grant.workspaceId}/settings`;
  const off = await f.request(settingsPath, { allowCreditModels: false }, f.grant, "PATCH");
  expect(off.status).toBe(200);
  expect((await off.json()).settings.allowCreditModels).toBe(false);
  // A workspace setting: the workspace keeps following (no) allowlist of its own.
  expect(await (await f.request(policyPath)).json()).toEqual({
    allowedProviders: null,
    allowedModels: null,
    includeNewerModels: false,
    source: "none",
    organization: null,
    allowCreditModels: false,
    creditBilling: true,
  });

  // Every credit model is gone from the list and refused at create (422, with
  // a reason that names credits); subscription and workspace-key models stay.
  const after = await f.parity(creditModels);
  expect(after.allowedModels).toContain("codex/gpt-6-sol");
  expect(after.allowedModels).toContain("workspace-anthropic/claude-fixture-model");
  expect(after.models.some((model) => model.cost === "credits")).toBe(false);
  const refused = await f.request(`/v1/workspaces/${f.grant.workspaceId}/sessions`, {
    model: creditModels[0],
    initialMessage: "Spend credits",
    visibility: "workspace",
    tools: [],
  });
  expect(refused.status).toBe(422);
  const refusedBody = await refused.json();
  const refusal = refusedBody.message;
  expect(refusal).toContain("uses credits, which are turned off in this workspace");
  expect(refusal).not.toMatch(/opengeni/i);
  // Typed, so a refused new chat words the rule instead of showing this text.
  expect(refusedBody.details).toEqual({
    code: "model_policy",
    modelId: expect.any(String),
    reason: "credits",
  });

  // An omitted model never falls back to a credit model.
  const implicit = await f.request(`/v1/workspaces/${f.grant.workspaceId}/sessions`, {
    initialMessage: "Use whatever the workspace allows",
    visibility: "workspace",
    tools: [],
  });
  expect(implicit.status).toBe(202);
  expect(creditModels).not.toContain((await implicit.json()).model);

  // Saving or removing an allowlist never turns credits back on, even one
  // that lists credit models or sends the field (PUT ignores it).
  const allowlistOnly = await f.request(
    policyPath,
    {
      allowedProviders: null,
      allowedModels: [...creditModels, "codex/gpt-6-sol"],
      allowCreditModels: true,
    },
    f.grant,
    "PUT",
  );
  expect(allowlistOnly.status).toBe(200);
  expect((await allowlistOnly.json()).allowCreditModels).toBe(false);
  await f.parity(creditModels);
  const removed = await f.request(policyPath, undefined, f.grant, "DELETE");
  expect(removed.status).toBe(200);
  expect((await removed.json()).allowCreditModels).toBe(false);
  await f.parity(creditModels);

  // A non-boolean value is refused rather than stored.
  const malformed = await f.request(settingsPath, { allowCreditModels: "no" }, f.grant, "PATCH");
  expect(malformed.status).toBe(400);
  expect((await (await f.request(policyPath)).json()).allowCreditModels).toBe(false);

  const on = await f.request(settingsPath, { allowCreditModels: true }, f.grant, "PATCH");
  expect(on.status).toBe(200);
  expect((await (await f.request(policyPath)).json()).allowCreditModels).toBe(true);
  expect((await f.config()).allowedModels).toEqual(expect.arrayContaining(creditModels));
}, 180_000);

test("PG: without credit billing a saved credits-off switch blocks nothing", async () => {
  if (!client || !shared) return;
  // OPENGENI_BILLING_MODE=disabled with no managed usage limits: nothing bills
  // credits, so deployment-identity models stay selectable and creatable.
  const f = await fixture();
  const before = await f.config();
  const creditModels = before.models
    .filter((model) => model.cost === "credits")
    .map((model) => model.id);
  expect(creditModels.length).toBeGreaterThan(0);

  const settingsPath = `/v1/workspaces/${f.grant.workspaceId}/settings`;
  const off = await f.request(settingsPath, { allowCreditModels: false }, f.grant, "PATCH");
  expect(off.status).toBe(200);
  expect((await off.json()).settings.allowCreditModels).toBe(false);
  // The saved value is kept, and the response tells the settings page to hide the switch.
  expect(
    await (await f.request(`/v1/workspaces/${f.grant.workspaceId}/model-policy`)).json(),
  ).toMatchObject({ allowCreditModels: false, creditBilling: false });

  const after = await f.parity();
  expect(after.allowedModels).toEqual(expect.arrayContaining(creditModels));
  const created = await f.request(`/v1/workspaces/${f.grant.workspaceId}/sessions`, {
    model: creditModels[0],
    initialMessage: "Use the deployment model",
    visibility: "workspace",
    tools: [],
  });
  expect(created.status).toBe(202);
}, 180_000);

test("PG: an effort the model does not offer is refused where it is chosen, and a saved one is fitted", async () => {
  const f = await fixture({
    openaiAllowedModels: "gpt-6-sol,gpt-6-luna",
    openaiModel: "gpt-6-luna",
    openaiAllowedReasoningEfforts: "low,medium,high",
    openaiReasoningEffort: "medium",
  });
  const root = `/v1/workspaces/${f.grant.workspaceId}`;
  const chosen = { model: "gpt-6-sol", reasoningEffort: "max" };
  const refused = async (response: Response) => {
    const text = await response.text();
    expect({ status: response.status, text }).toMatchObject({
      status: 422,
      text: expect.stringContaining("does not offer reasoning effort"),
    });
  };
  const start = (body: Record<string, unknown>) =>
    f.request(`${root}/sessions`, {
      initialMessage: "Test effort",
      visibility: "workspace",
      tools: [],
      ...body,
    });
  await refused(await start(chosen));
  // Not offered either, but the adapters run it.
  expect((await start({ ...chosen, reasoningEffort: "minimal" })).status).toBe(202);
  const created = await start({ ...chosen, reasoningEffort: "high" });
  expect(created.status).toBe(202);
  const session = await created.json();

  const send = (payload: Record<string, unknown>) =>
    f.request(`${root}/sessions/${session.id}/events`, {
      type: "user.message",
      clientEventId: crypto.randomUUID(),
      payload: { text: "Again", ...payload },
    });
  await refused(await send(chosen));
  // A chat saved with such an effort before runs again without a new choice.
  await shared!.admin`update sessions set reasoning_effort = 'max' where id = ${session.id}`;
  const sent = await send({});
  expect({ status: sent.status, body: sent.ok ? null : await sent.text() }).toMatchObject({
    body: null,
  });
  const [turn] = await shared!.admin<{ effort: string }[]>`
    select reasoning_effort as effort from session_turns
    where session_id = ${session.id} order by created_at desc limit 1`;
  expect(turn!.effort).toBe("high");

  const schedule = (agentConfig: Record<string, unknown>) =>
    f.request(`${root}/scheduled-tasks`, {
      name: "Effort",
      schedule: { type: "manual" },
      runMode: "new_session_per_run",
      agentConfig: { prompt: "Report", tools: [], ...agentConfig },
    });
  await refused(await schedule(chosen));
  const saved = await schedule({ ...chosen, reasoningEffort: "high" });
  const task = await saved.json();
  expect({ ok: saved.ok, task }).toMatchObject({ ok: true });
  const patch = (body: Record<string, unknown>) =>
    f.request(`${root}/scheduled-tasks/${task.id}`, body, f.grant, "PATCH");
  await refused(await patch({ agentConfigPatch: { reasoningEffort: "max" } }));
  await refused(
    await patch({ agentConfig: { ...task.agentConfig, prompt: "New", reasoningEffort: "max" } }),
  );
  // A schedule saved with it before can still be edited; its runs fit it.
  await shared!.admin`
    update scheduled_tasks
    set agent_config = jsonb_set(agent_config, '{reasoningEffort}', '"max"') where id = ${task.id}`;
  const edited = await patch({ agentConfigPatch: { prompt: "New" } });
  expect({ status: edited.status, text: await edited.text() }).toMatchObject({ status: 200 });
}, 60_000);
