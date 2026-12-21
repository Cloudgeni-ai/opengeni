import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { configuredModelListPricingSchedules, type Settings } from "@opengeni/config";
import {
  bootstrapWorkspace,
  checkWorkspaceAllowance,
  createDb,
  createSession,
  getWorkspaceUsage,
  initializeSessionStartAtomically,
  listOrganizationDeploymentModelListPrices,
  listOrganizationDeploymentModelListPricesForWorkspace,
  OrganizationModelProviderConflictError,
  recordModelCallFact,
  setOrganizationDeploymentModelListPrice,
  setWorkspaceAllowance,
  type DbClient,
} from "@opengeni/db";
import { normalizeModelCallUsage } from "@opengeni/runtime";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";

import { settleModelUsage } from "../src/billing/model-usage-settlement";
import { settingsWithModelProviderCredentials } from "../src/model-provider-credentials";

// A self-hosted deployment serves its Azure OpenAI deployments by name
// (OPENGENI_OPENAI_ALLOWED_MODELS), so no catalogue rate prices their usage.
// An organization owner or admin gives such a model a list price; the
// organization's calls are then recorded with a cost estimate that spend
// limits count, while debits, other organizations and an operator's own
// price are unaffected, and usage already recorded keeps its cost.

setDefaultTimeout(60_000);
const DEPLOYMENT = "reasoning-deployment";
const OWN_RATE = {
  basis: "custom" as const,
  pricing: { inputMicrosPerMillionTokens: 2_000_000, outputMicrosPerMillionTokens: 8_000_000 },
};
// 100k input at $2 + 10k output at $8 per 1M tokens.
const OWN_RATE_COST = 200_000 + 80_000;

function deploymentSettings(extra: Partial<Settings> = {}): Settings {
  return testSettings({
    // Organization prices apply only off Stripe (a Stripe-billed deployment
    // refuses the price routes); the debit assertion passes Stripe itself.
    billingMode: "disabled",
    usageLimitsMode: "none",
    environmentsEncryptionKey: randomBytes(32).toString("base64"),
    openaiProvider: "azure",
    azureOpenaiBaseUrl: "https://res.openai.azure.com/openai/v1",
    azureOpenaiApiKey: "azure-deployment-key",
    openaiModel: DEPLOYMENT,
    openaiAllowedModels: DEPLOYMENT,
    ...extra,
  }) as Settings;
}
const settings = deploymentSettings();

let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("deployment-model-list-pricing");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);

/** An organization with an owner, a plain member and one session in its workspace. */
async function organization() {
  const subjectId = `user:deployment-pricing:${crypto.randomUUID()}`;
  const memberSubjectId = `user:deployment-pricing-member:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: crypto.randomUUID(),
    accountName: "Deployment pricing",
    workspaceExternalSource: "test",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Deployment pricing",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  for (const [subject, role] of [
    [subjectId, "owner"],
    [memberSubjectId, "member"],
  ] as const) {
    const [personal] = await shared!.admin<{ id: string }[]>`
      insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal') returning id`;
    await shared!.admin`
      insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id)
      values (${grant.accountId}, ${subject}, ${role}, 'active', ${personal!.id})`;
  }
  const session = await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    initialMessage: "test",
    resources: [],
    metadata: {},
    model: "scripted",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId },
    createdByContext: {},
  });
  await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  const [turn] = await shared!.admin`
    select id from session_turns where session_id=${session.id} order by created_at limit 1`;
  return {
    actor: { organizationId: grant.accountId, actorSubjectId: subjectId },
    member: { organizationId: grant.accountId, actorSubjectId: memberSubjectId },
    scope: { accountId: grant.accountId, workspaceId: grant.workspaceId!, subjectId },
    sessionId: session.id,
    turnId: String(turn!.id),
  };
}

type Organization = Awaited<ReturnType<typeof organization>>;

/** Serve and record one 100k-input, 10k-output call of the deployment model, as a turn does. */
async function serveCall(
  fixture: Organization,
  options: { base?: Settings; chargesOpenGeniCredits?: boolean } = {},
) {
  const execution = await settingsWithModelProviderCredentials(client.db, {
    accountId: fixture.scope.accountId,
    workspaceId: fixture.scope.workspaceId,
    settings: options.base ?? settings,
    productModelId: DEPLOYMENT,
    codexSubscriptionActive: false,
  });
  const sourceKey = `response-${crypto.randomUUID()}`;
  const billing = await settleModelUsage(execution, client.db, {
    accountId: fixture.scope.accountId,
    workspaceId: fixture.scope.workspaceId,
    model: DEPLOYMENT,
    chargesOpenGeniCredits: options.chargesOpenGeniCredits ?? false,
    countsTowardTokenCap: false,
    normalizedUsage: normalizeModelCallUsage({
      inputTokens: 100_000,
      outputTokens: 10_000,
      totalTokens: 110_000,
    }),
    sourceId: sourceKey,
  });
  await recordModelCallFact(client.db, {
    accountId: fixture.scope.accountId,
    workspaceId: fixture.scope.workspaceId,
    sessionId: fixture.sessionId,
    turnId: fixture.turnId,
    sourceKey,
    provider: "azure",
    providerApi: "responses",
    model: DEPLOYMENT,
    billingPath: billing.billingPath,
    pricedCostMicros: billing.pricedCostMicros,
    estimatedProviderCostMicros: billing.estimatedProviderCostMicros,
    pricingSource: billing.pricingSource,
    inputTokens: 100_000,
    outputTokens: 10_000,
    totalTokens: 110_000,
  });
  return { billing, execution, sourceKey };
}

async function listPriceAllowance(fixture: Organization, includedCredits: number) {
  await setWorkspaceAllowance(client.db, {
    ...fixture.scope,
    actorSubjectId: fixture.scope.subjectId,
    includedCredits,
    period: "monthly",
    unbilledUsage: "list_price",
    expectedVersion: 0,
  });
}

const exhausted = (fixture: Organization) =>
  checkWorkspaceAllowance(client.db, { ...fixture.scope, fundedWithoutCredits: true });

test("an unpriced deployment model is priced from the organization's price on the next call", async () => {
  if (!shared) return;
  const fixture = await organization();
  const other = await organization();
  await listPriceAllowance(fixture, OWN_RATE_COST - 1);

  const before = await serveCall(fixture);
  expect(configuredModelListPricingSchedules(before.execution)[DEPLOYMENT]).toBeUndefined();
  expect(before.billing).toMatchObject({ estimatedProviderCostMicros: null, pricingSource: null });
  expect(await exhausted(fixture)).toBeNull();

  const saved = await setOrganizationDeploymentModelListPrice(client.db, {
    ...fixture.actor,
    modelId: DEPLOYMENT,
    expectedVersion: 0,
    price: OWN_RATE,
  });
  expect(saved).toMatchObject({ modelId: DEPLOYMENT, price: OWN_RATE, version: 1 });

  const { billing } = await serveCall(fixture);
  expect(billing).toMatchObject({
    billingPath: "external",
    pricedCostMicros: 0,
    pricingSource: "configured_list_price",
    estimatedProviderCostMicros: OWN_RATE_COST,
  });
  expect((await getWorkspaceUsage(client.db, fixture.scope)).workspace.used).toBe(OWN_RATE_COST);
  expect(await exhausted(fixture)).toMatchObject({ code: "allowance_exhausted" });

  // The call recorded before the price keeps its unknown cost.
  const facts = await shared!.admin<
    { source_key: string; estimated_provider_cost_micros: unknown }[]
  >`
    select source_key, estimated_provider_cost_micros from model_call_facts
    where account_id = ${fixture.scope.accountId}::uuid`;
  expect(
    facts.find((fact) => fact.source_key === before.sourceKey)?.estimated_provider_cost_micros,
  ).toBeNull();

  // Another organization's usage of the same model stays unpriced.
  expect((await serveCall(other)).billing.estimatedProviderCostMicros).toBeNull();
});

test("the organization's price never becomes debit authority or beats the operator's", async () => {
  if (!shared) return;
  const fixture = await organization();
  await setOrganizationDeploymentModelListPrice(client.db, {
    ...fixture.actor,
    modelId: DEPLOYMENT,
    expectedVersion: 0,
    price: OWN_RATE,
  });
  // A credit-charged call still needs the deployment's own price.
  await expect(
    serveCall(fixture, {
      base: deploymentSettings({ billingMode: "stripe" }),
      chargesOpenGeniCredits: true,
    }),
  ).rejects.toThrow(/Missing model pricing/);
  // An operator OPENGENI_MODEL_PRICING_JSON entry by deployment name wins.
  const operator = deploymentSettings({
    modelPricingJson: JSON.stringify({
      [DEPLOYMENT]: {
        inputMicrosPerMillionTokens: 1_000_000,
        outputMicrosPerMillionTokens: 1_000_000,
      },
    }),
  });
  const { billing } = await serveCall(fixture, { base: operator });
  expect(billing.estimatedProviderCostMicros).toBe(100_000 + 10_000);
});

test("only an owner or admin writes a price, with the version they read", async () => {
  if (!shared) return;
  const fixture = await organization();
  await expect(
    setOrganizationDeploymentModelListPrice(client.db, {
      ...fixture.member,
      modelId: DEPLOYMENT,
      expectedVersion: 0,
      price: OWN_RATE,
    }),
  ).rejects.toThrow();
  await expect(
    listOrganizationDeploymentModelListPrices(client.db, fixture.member),
  ).rejects.toThrow();

  const write = (expectedVersion: number, price: typeof OWN_RATE | null) =>
    setOrganizationDeploymentModelListPrice(client.db, {
      ...fixture.actor,
      modelId: DEPLOYMENT,
      expectedVersion,
      price,
    });
  // Clearing a price never set writes nothing.
  expect(await write(0, null)).toMatchObject({ price: null, version: 0 });
  expect(await write(0, OWN_RATE)).toMatchObject({ version: 1 });
  // The same change again, from the same version, is a replay, not a conflict.
  expect(await write(0, OWN_RATE)).toMatchObject({ version: 1 });
  await expect(
    write(0, {
      basis: "custom",
      pricing: { ...OWN_RATE.pricing, outputMicrosPerMillionTokens: 1 },
    }),
  ).rejects.toBeInstanceOf(OrganizationModelProviderConflictError);
  expect(
    await listOrganizationDeploymentModelListPricesForWorkspace(client.db, fixture.scope),
  ).toEqual({ [DEPLOYMENT]: OWN_RATE });

  // A cleared price keeps its version, and its usage is unknown again.
  expect(await write(1, null)).toMatchObject({ price: null, version: 2 });
  expect(await listOrganizationDeploymentModelListPrices(client.db, fixture.actor)).toMatchObject([
    { modelId: DEPLOYMENT, price: null, version: 2 },
  ]);
  expect(
    await listOrganizationDeploymentModelListPricesForWorkspace(client.db, fixture.scope),
  ).toEqual({});
  expect((await serveCall(fixture)).billing.estimatedProviderCostMicros).toBeNull();
});
