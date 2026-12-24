import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { startPgWireProxy, type PgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { testSettings } from "@opengeni/testing/settings";
import { claudeProviderId, withDirectModelProviders } from "@opengeni/config";
import { directModelConnectionSpec } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createConnection,
  createDb,
  encryptEnvironmentValue,
  loadDirectModelProviderConnection,
  loadModelProviderExecutionInputs,
  loadOrganizationModelProviderApiKey,
  workspaceProviderApiKeyConnectionSpec,
  withDatabaseTimingObserver,
  type DbClient,
  type WorkspaceCustomModelProviderKind,
} from "@opengeni/db";
import {
  settingsWithCodexCredential,
  settingsWithWorkspaceGatewayCredential,
  settingsWithWorkspaceOpenRouterCredential,
  settingsWithWorkspaceOpperCredential,
  settingsWithOrganizationProviderCredentials,
  settingsWithModelProviderCredentials,
  withXaiSubscriptionProvider,
} from "../src/model-provider-credentials";

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let proxy: PgWireProxy;
let proxied: DbClient;
const key = new Uint8Array(32).fill(7);
const settings = testSettings({
  environmentsEncryptionKey: Buffer.from(key).toString("base64"),
  claudeSubscriptionEnabled: true,
});
const kinds: WorkspaceCustomModelProviderKind[] = [
  "vercel_gateway",
  "openrouter",
  "opper",
  "anthropic",
  "claude_subscription",
];
type Scope = { accountId: string; workspaceId: string };
const actor = "user:execution-input-fixture";
beforeAll(async () => {
  shared = await acquireSharedTestDatabase("model-provider-execution-inputs");
  if (!shared) throw new Error("Execution input equivalence requires PostgreSQL");
  client = createDb(shared.appUrl);
  proxy = await startPgWireProxy(shared.appUrl);
  proxied = createDb(proxy.url, { max: 2 });
}, 180_000);
afterAll(async () => {
  await proxied?.close();
  await proxy?.close();
  await client?.close();
  await shared?.release();
}, 180_000);

async function world(): Promise<Scope> {
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Execution fixture",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Execution fixture",
    subjectId: actor,
  });
  const { accountId, workspaceId } = access.workspaceGrants[0]!;
  return { accountId, workspaceId };
}

// The pre-batch execution path remains the oracle, using its individually scoped
// readers. Compare the complete Settings object, including catalog JSON order and
// synthetic fixture keys, rather than only the selected provider's model.
async function serial(scope: Scope, config = settings, productModelId: string | null = null) {
  let result = await settingsWithCodexCredential(client.db, scope.workspaceId, config, false);
  if (result.supergrokSubscriptionEnabled) result = withXaiSubscriptionProvider(result);
  result = await settingsWithWorkspaceGatewayCredential(
    client.db,
    scope.accountId,
    scope.workspaceId,
    result,
    productModelId,
  );
  result = await settingsWithWorkspaceOpenRouterCredential(
    client.db,
    scope.accountId,
    scope.workspaceId,
    result,
    productModelId,
  );
  result = await settingsWithWorkspaceOpperCredential(
    client.db,
    scope.accountId,
    scope.workspaceId,
    result,
    productModelId,
  );
  result = await settingsWithOrganizationProviderCredentials(
    client.db,
    scope.accountId,
    scope.workspaceId,
    result,
    productModelId,
  );
  const direct = await loadDirectModelProviderConnection(
    client.db,
    result,
    scope.workspaceId,
    productModelId ?? "",
  );
  return direct ? withDirectModelProviders(result, [direct]) : result;
}
const batched = (scope: Scope, config = settings, productModelId: string | null = null) =>
  settingsWithModelProviderCredentials(client.db, {
    ...scope,
    settings: config,
    productModelId,
    codexSubscriptionActive: false,
  });

async function connect(
  scope: Scope,
  kind: WorkspaceCustomModelProviderKind,
  organization: boolean,
) {
  if (kind === "claude_subscription") return;
  if (organization) {
    await shared!.admin`
      insert into organization_model_provider_connections
        (account_id, provider_kind, credential_encrypted, operation_id, request_hash,
         updated_by_subject_id, allowed_workspace_ids, allow_personal_workspaces)
      values (${scope.accountId}, ${kind}, ${encryptEnvironmentValue(key, `test-org-${kind}`)},
        ${crypto.randomUUID()}, ${"a".repeat(64)}, ${actor}, array[${scope.workspaceId}::uuid], false)`;
  } else {
    const spec = workspaceProviderApiKeyConnectionSpec(kind);
    await createConnection(client.db, {
      ...scope,
      subjectId: null,
      providerDomain: spec.providerDomain.toUpperCase(),
      kind: "api_key",
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({ apiKey: `test-workspace-${kind}` }),
      ),
      metadata: { credentialRole: spec.credentialRole },
      createdBySubjectId: actor,
    });
  }
}
async function models(scope: Scope, kind: WorkspaceCustomModelProviderKind, organization: boolean) {
  for (const [upstream, retired] of [
    ["test-b", false],
    ["test-a", false],
    ["test-retired", true],
  ] as const) {
    if (organization) {
      await shared!.admin`
        insert into organization_model_provider_custom_models
          (account_id, provider_kind, upstream_model_id, create_operation_id, create_request_hash,
           created_by_subject_id, retired_at)
        values (${scope.accountId}, ${kind}, ${upstream}, ${crypto.randomUUID()}, ${"b".repeat(64)}, ${actor}, ${retired ? new Date() : null})`;
    } else {
      await shared!.admin`
        insert into workspace_gateway_custom_models
          (account_id, workspace_id, provider_kind, upstream_model_id, create_operation_id,
           create_request_hash, created_by_subject_id, retired_at)
        values (${scope.accountId}, ${scope.workspaceId}, ${kind}, ${upstream},
          ${crypto.randomUUID()}, ${"b".repeat(64)}, ${actor}, ${retired ? new Date() : null})`;
    }
  }
}

test("one scope replaces the serial provider reads without changing settings", async () => {
  const scope = await world();
  let before = 0;
  let after = 0;
  const expected = await withDatabaseTimingObserver(
    (e) => {
      if (e.stage === "transaction_admission") before++;
    },
    () => serial(scope),
  );
  const actual = await withDatabaseTimingObserver(
    (e) => {
      if (e.stage === "transaction_admission") after++;
    },
    () => batched(scope),
  );
  expect(actual).toEqual(expected);
  // The serial reference reads each organization provider kind twice (catalog, then
  // credential); #5359 added OpenAI and Azure OpenAI, so it grew from 18 to 22,
  // the organization's OpenAI-compatible endpoints add one read, and its
  // prices for the deployment's own models another.
  expect(before).toBe(24);
  expect(after).toBe(1);
  for (const config of [
    { ...settings, environmentsEncryptionKey: undefined },
    { ...settings, claudeSubscriptionEnabled: false },
  ]) {
    expect(await batched(scope, config)).toEqual(await serial(scope, config));
  }
});

test("the organization's deployment model prices read the same either way", async () => {
  const scope = await world();
  await shared!.admin`
    insert into organization_deployment_model_list_prices
      (account_id, model_id, price_basis_model_id, updated_by_subject_id)
    values (${scope.accountId}, 'reasoning-deployment', 'gpt-6-astra', ${actor}),
      (${scope.accountId}, 'cleared-deployment', null, ${actor})`;
  const actual = await batched(scope);
  expect(actual.organizationDeploymentModelListPrices).toEqual({
    "reasoning-deployment": { basis: "model", modelId: "gpt-6-astra" },
  });
  expect(actual).toEqual(await serial(scope));
});

test.each(kinds)(
  "preserves %s workspace and organization catalogs, credentials and retired selections",
  async (kind) => {
    const scope = await world();
    for (const organization of [false, true]) {
      await connect(scope, kind, organization);
      expect(await batched(scope)).toEqual(await serial(scope));
      await models(scope, kind, organization);
      expect(await batched(scope)).toEqual(await serial(scope));
      const scopeName = organization ? "organization" : "workspace";
      const prefix =
        kind === "anthropic" || kind === "claude_subscription"
          ? claudeProviderId(kind, scopeName)
          : `${scopeName}-${kind === "vercel_gateway" ? "gateway" : kind}`;
      const selected = `${prefix}/test-retired`;
      expect(await batched(scope, settings, selected)).toEqual(
        await serial(scope, settings, selected),
      );
      const disabled = { ...settings, claudeSubscriptionEnabled: false };
      expect(await batched(scope, disabled)).toEqual(await serial(scope, disabled));
    }
  },
);

test("missing encryption keys keep the same workspace refusal and organization no-key behavior", async () => {
  const config = { ...settings, environmentsEncryptionKey: undefined };
  const organization = await world();
  await connect(organization, "openrouter", true);
  await models(organization, "openrouter", true);
  expect(await batched(organization, config)).toEqual(await serial(organization, config));
  const workspace = await world();
  await connect(workspace, "openrouter", false);
  await expect(serial(workspace, config)).rejects.toThrow("OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY");
  await expect(batched(workspace, config)).rejects.toThrow("OPENGENI_ENVIRONMENTS_ENCRYPTION_KEY");
});

test("snapshots do not reuse another workspace or a prior call's connections", async () => {
  const scope = await world();
  const other = await world();
  await connect(scope, "openrouter", false);
  const read = (target: Scope) =>
    loadModelProviderExecutionInputs(client.db, {
      ...target,
      claudeSubscriptionEnabled: true,
      loadOrganizationCredentials: true,
    });
  expect((await read(scope)).workspaceConnections).toHaveLength(1);
  expect((await read(other)).workspaceConnections).toHaveLength(0);
  await connect(other, "opper", false);
  expect((await read(other)).workspaceConnections[0]!.providerDomain.toLowerCase()).toBe(
    workspaceProviderApiKeyConnectionSpec("opper").providerDomain,
  );
  expect(await batched(other)).toEqual(await serial(other));
});

test("mixed provider catalogs retain the full overlay order and the selected direct model", async () => {
  const scope = await world();
  for (const kind of kinds)
    for (const organization of [false, true]) {
      await connect(scope, kind, organization);
      await models(scope, kind, organization);
    }
  expect(await batched(scope)).toEqual(await serial(scope));
  for (const provider of ["openai", "azure_openai"] as const) {
    const connection = await createConnection(client.db, {
      ...scope,
      subjectId: null,
      providerDomain: provider === "openai" ? "api.openai.com" : "fixture.openai.azure.com",
      kind: "api_key",
      createdBySubjectId: actor,
      credentialEncrypted: encryptEnvironmentValue(
        key,
        JSON.stringify({ apiKey: "test-direct-key" }),
      ),
      metadata: {
        credentialRole: `direct_${provider}`,
        directModelProvider: {
          provider,
          model: "fixture-model",
          ...(provider === "azure_openai" ? { endpoint: "https://fixture.openai.azure.com" } : {}),
        },
      },
    });
    const model = directModelConnectionSpec(connection)!.modelId;
    expect(await batched(scope, settings, model)).toEqual(await serial(scope, settings, model));
  }
});

test("prepared inputs cannot silently drop providers after execution flags change", async () => {
  const scope = await world();
  const prepared = await loadModelProviderExecutionInputs(client.db, {
    ...scope,
    claudeSubscriptionEnabled: false,
    loadOrganizationCredentials: false,
  });
  await expect(
    settingsWithOrganizationProviderCredentials(
      client.db,
      scope.accountId,
      scope.workspaceId,
      settings,
      null,
      prepared,
    ),
  ).rejects.toThrow("subscription settings");
  await expect(
    loadOrganizationModelProviderApiKey(
      client.db,
      settings,
      { ...scope, providerKind: "openrouter" },
      prepared,
    ),
  ).rejects.toThrow("encryption settings");
});

test("the shared listing preserves tie-breaks and the broker still checks revocation", async () => {
  const scope = await world();
  await models(scope, "openrouter", false);
  const spec = workspaceProviderApiKeyConnectionSpec("openrouter");
  const connections = [];
  for (const value of ["test-older", "test-newer"]) {
    const row = await createConnection(client.db, {
      ...scope,
      subjectId: null,
      providerDomain: spec.providerDomain,
      kind: "api_key",
      credentialEncrypted: encryptEnvironmentValue(key, JSON.stringify({ apiKey: value })),
      metadata: { credentialRole: spec.credentialRole },
      createdBySubjectId: actor,
    });
    connections.push({ ...row, value });
  }
  await shared!
    .admin`update connections set created_at='2026-01-01' where workspace_id=${scope.workspaceId}`;
  const expected = [...connections].sort((a, b) => b.id.localeCompare(a.id))[0]!;
  const result = await batched(scope);
  expect(result).toEqual(await serial(scope));
  expect(
    JSON.parse(result.modelProvidersJson).find(
      (p: { id: string }) => p.id === "workspace-openrouter",
    ).apiKey,
  ).toBe(expected.value);
  const prepared = await loadModelProviderExecutionInputs(client.db, {
    ...scope,
    claudeSubscriptionEnabled: true,
    loadOrganizationCredentials: true,
  });
  await shared!
    .admin`update connections set status='revoked' where workspace_id=${scope.workspaceId}`;
  // Metadata alone never authorizes a cached credential: the broker observes the
  // revocation even when the connection was active in this execution's listing.
  expect(
    await settingsWithWorkspaceOpenRouterCredential(
      client.db,
      scope.accountId,
      scope.workspaceId,
      settings,
      null,
      prepared,
    ),
  ).toEqual(
    await settingsWithWorkspaceOpenRouterCredential(
      client.db,
      scope.accountId,
      scope.workspaceId,
      settings,
    ),
  );
});

test("MP-KEYS-12: an organization's several Anthropic API keys reach only its Anthropic API provider", async () => {
  const scope = await world();
  await connect(scope, "anthropic", true);
  await models(scope, "anthropic", true);
  await models(scope, "claude_subscription", true);
  const members = ["second", "third"].map((name) => ({
    id: crypto.randomUUID(),
    label: name,
    credentialEncrypted: encryptEnvironmentValue(key, `test-org-anthropic-${name}`),
    credentialDigest: name.padEnd(64, "0"),
    anthropicOrganizationId: null,
    createdAt: new Date().toISOString(),
    createdBySubjectId: actor,
  }));
  await shared!.admin`
    update organization_model_provider_connections
    set api_key_members = ${shared!.admin.json(members)},
      api_key_credit_refusals = ${shared!.admin.json({ [members[1]!.id]: new Date().toISOString() })}
    where account_id = ${scope.accountId} and provider_kind = 'anthropic'`;
  const actual = await batched(scope);
  expect(actual).toEqual(await serial(scope));
  const providers = JSON.parse(actual.modelProvidersJson!) as {
    id: string;
    apiKey?: string;
    anthropic?: { apiKeys?: { id: string; apiKey: string }[] };
  }[];
  const anthropic = providers.find((provider) => provider.id === "organization-anthropic");
  // Its own key first; the key out of credits is left out.
  expect(anthropic?.anthropic?.apiKeys).toEqual([
    { id: "primary-v1", apiKey: "test-org-anthropic" },
    { id: members[0]!.id, apiKey: "test-org-anthropic-second" },
  ]);
  expect(anthropic?.apiKey).toBe("test-org-anthropic");
  for (const provider of providers)
    if (provider.id !== "organization-anthropic")
      expect(provider.anthropic?.apiKeys).toBeUndefined();
});

test("the provider reads share their round trips on the one connection", async () => {
  const scope = await world();
  await connect(scope, "openrouter", true);
  await connect(scope, "anthropic", false);
  const input = { ...scope, claudeSubscriptionEnabled: true, loadOrganizationCredentials: true };
  // Warm the pool and prepared statements, then count the reads at a fixed
  // one-way delay. One at a time, every read waits a full delay of its own;
  // pipelined, the independent reads wait for one delay together.
  // Both connections: the first read's COMMIT may still be under way.
  await Promise.all([1, 2].map(() => loadModelProviderExecutionInputs(proxied.db, input)));
  const delayMs = 50;
  proxy.setDelayMs(delayMs);
  proxy.reset();
  const started = performance.now();
  const loaded = await loadModelProviderExecutionInputs(proxied.db, input);
  const elapsed = performance.now() - started;
  const { roundTrips } = proxy.counts();
  proxy.setDelayMs(0);
  expect(loaded).toEqual(await loadModelProviderExecutionInputs(client.db, input));
  expect(roundTrips).toBeGreaterThanOrEqual(12);
  // Serial reads took at least one delay per round trip.
  expect(elapsed).toBeLessThan((roundTrips * delayMs) / 2);
});

test("inputs read ahead are used only for the flags this overlay derives", async () => {
  const scope = await world();
  await connect(scope, "openrouter", true);
  await models(scope, "openrouter", true);
  const expected = await batched(scope);
  const readAhead = (flags: {
    claudeSubscriptionEnabled: boolean;
    loadOrganizationCredentials: boolean;
  }) => loadModelProviderExecutionInputs(client.db, { ...scope, ...flags });
  const run = async (preparedInputs: ReturnType<typeof readAhead>) => {
    let reads = 0;
    const actual = await withDatabaseTimingObserver(
      (e) => {
        if (e.stage === "transaction_admission") reads++;
      },
      () =>
        settingsWithModelProviderCredentials(client.db, {
          ...scope,
          settings,
          productModelId: null,
          codexSubscriptionActive: false,
          preparedInputs,
        }),
    );
    expect(actual).toEqual(expected);
    return reads;
  };
  const matching = readAhead({
    claudeSubscriptionEnabled: true,
    loadOrganizationCredentials: true,
  });
  await matching;
  expect(await run(matching)).toBe(0);
  for (const flags of [
    { claudeSubscriptionEnabled: false, loadOrganizationCredentials: true },
    { claudeSubscriptionEnabled: true, loadOrganizationCredentials: false },
  ]) {
    const other = readAhead(flags);
    await other;
    expect(await run(other)).toBe(1);
  }
  // Inputs read for another workspace are never used here.
  const other = await world();
  const elsewhere = loadModelProviderExecutionInputs(client.db, {
    ...other,
    claudeSubscriptionEnabled: true,
    loadOrganizationCredentials: true,
  });
  await elsewhere;
  expect(await run(elsewhere)).toBe(1);
  const failed = Promise.reject(new Error("read ahead failed")) as ReturnType<typeof readAhead>;
  void failed.catch(() => undefined);
  expect(await run(failed)).toBe(1);
});
