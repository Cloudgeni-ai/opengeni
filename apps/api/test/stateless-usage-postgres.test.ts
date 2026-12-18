import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import * as core from "@opengeni/core";
import * as db from "@opengeni/db";
import { UsageEvent } from "@opengeni/contracts";
import { normalizeModelCallUsage } from "@opengeni/runtime/model-call";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { createModelCallService } from "../src/model-calls/service";

let shared: RestrictedRuntimeTestDatabase;
let client: db.DbClient;
beforeAll(async () => {
  const fixture = await acquireRestrictedRuntimeTestDatabase("stateless-usage");
  if (!fixture) throw new Error("Stateless usage tests require PostgreSQL");
  shared = fixture;
  client = db.createDb(fixture.appUrl, { searchPath: fixture.schema });
}, 600_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});
function stub<T extends object, K extends keyof T>(target: T, key: K, value: unknown) {
  const spy = spyOn(target, key as never).mockImplementation((async () => value) as never);
  restores.push(() => spy.mockRestore());
}

async function caller() {
  const id = crypto.randomUUID();
  const access = await db.bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: id,
    accountName: "Inference",
    workspaceExternalSource: "test",
    workspaceExternalId: id,
    workspaceName: "Inference",
    subjectId: `subject:${id}`,
  });
  const grant = access.workspaceGrants[0]!;
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    subjectId: grant.subjectId,
    grant: { ...grant, principalKind: "api_key" as const },
    requestId: crypto.randomUUID(),
  };
}

// Keep the route's pricing overlay, settlement and restricted ledger reads real.
const model = "organization-azure-openai/index-v2";
function embeddings(price: string | null, usage: Record<string, number> | null) {
  stub(db, "getOrganizationModelProviderCustomModelForExecution", {
    kind: "embedding",
    upstreamModelId: "index-v2",
    retiredAt: null,
    listPricingModelId: price,
    listPricing: null,
    providerKind: "azure_openai",
  });
  stub(db, "loadOrganizationModelProviderCredential", {
    apiKey: "fixture",
    endpoint: "https://fixture.openai.azure.com",
  });
  stub(core, "admitModelCall", { allowed: true });
  const bodies: unknown[] = [];
  const service = createModelCallService({
    db: client.db,
    settings: testSettings({ billingMode: "disabled" }),
    embeddingsFetch: (async (_url: unknown, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return Response.json({
        object: "list",
        data: [{ object: "embedding", index: 0, embedding: [0.5] }],
        model: "text-embedding-3-large",
        usage,
      });
    }) as typeof fetch,
  });
  return { service, bodies };
}

test("one immutable priced embedding per source, without a token-cap event, credit debit or session", async () => {
  const scope = await caller();
  const other = await caller();
  const { service, bodies } = embeddings("text-embedding-3-large", {
    prompt_tokens: 10_000,
    total_tokens: 10_000,
  });
  const tenantLabel = "tenant-a/index";
  const request = { model, input: "never recorded", tenantLabel };
  await service.embed({ ...scope, request });
  expect(bodies).toEqual([{ model: "index-v2", input: request.input }]);
  const rows = await db.listUsageEvents(client.db, scope);
  expect(rows).toHaveLength(1);
  const event = UsageEvent.parse(rows[0]);
  expect(event).toMatchObject({
    eventType: "model.cost",
    quantity: 0,
    tenantLabel,
    sourceResourceId: `model_call:${scope.requestId}`,
    modelCall: {
      model,
      kind: "embedding",
      inputTokens: 10_000,
      outputTokens: 0,
      totalTokens: 10_000,
      providerCostMicros: 1300,
      costSource: "estimate",
      cachedTokens: null,
      cacheWriteTokens: null,
      reasoningTokens: null,
    },
  });
  expect(await db.listUsageEvents(client.db, other)).toHaveLength(0);
  const [raw] =
    await shared.admin`select session_id, turn_id, initiator_context from usage_events where account_id=${scope.accountId}`;
  expect(raw?.session_id).toBeNull();
  expect(raw?.turn_id).toBeNull();
  expect(JSON.stringify(raw)).not.toContain(request.input);
  expect(
    await shared.admin`select id from credit_ledger_entries where account_id=${scope.accountId} and source_id=${event.sourceResourceId}`,
  ).toHaveLength(0);
  // DB-only replay, even after the price and label change, cannot rewrite the first receipt.
  await core.settleModelUsage(testSettings({}), client.db, {
    accountId: scope.accountId,
    workspaceId: scope.workspaceId,
    sourceId: event.sourceResourceId!,
    initiator: { kind: "service", subjectId: scope.subjectId },
    initiatorContext: { tenantLabel: "different", model, modelCallId: scope.requestId },
    statelessKind: "embedding",
    model,
    chargesOpenGeniCredits: false,
    countsTowardTokenCap: false,
    normalizedUsage: normalizeModelCallUsage({ inputTokens: 1, outputTokens: 0 }),
  });
  expect(await db.listUsageEvents(client.db, scope)).toEqual(rows);
}, 60_000);

test.each(["stripe", "disabled"] as const)(
  "credit model: one attribution, unchanged cap and debit (%s)",
  async (billingMode) => {
    const scope = await caller();
    const settings = testSettings({
      billingMode,
      usageLimitsMode: "none",
      modelPricingJson: JSON.stringify({
        "priced-model": {
          inputMicrosPerMillionTokens: 2_000_000,
          cachedInputMicrosPerMillionTokens: 500_000,
          outputMicrosPerMillionTokens: 8_000_000,
        },
      }),
    });
    const tenantLabel = "tenant-a/summary";
    const input: core.ModelUsageSettlementInput = {
      accountId: scope.accountId,
      workspaceId: scope.workspaceId,
      sourceId: `model_call:${scope.requestId}`,
      model: "priced-model",
      statelessKind: "chat",
      billingOrigin: "api",
      initiator: { kind: "service", subjectId: scope.subjectId },
      initiatorContext: { modelCallId: scope.requestId, tenantLabel },
      chargesOpenGeniCredits: true,
      countsTowardTokenCap: true,
      normalizedUsage: normalizeModelCallUsage({
        inputTokens: 1000,
        outputTokens: 50,
        inputTokensDetails: { cached_tokens: 400 },
      }),
    };
    const { charges } = core.planModelUsageSettlement(settings, input);
    const settled = await core.settleModelUsage(settings, client.db, input);
    await core.settleModelUsage(settings, client.db, input);
    const events = await db.listUsageEvents(client.db, scope);
    expect(events).toHaveLength(2);
    const cap = events.find((row) => row.eventType === "model.tokens");
    expect(cap?.quantity).toBe(1050);
    expect(cap).not.toHaveProperty("modelCall");
    const cost = events.find((row) => row.eventType === "model.cost");
    expect(cost).toMatchObject({
      quantity: settled.pricedCostMicros,
      tenantLabel,
      modelCall: {
        kind: "chat",
        model: input.model,
        inputTokens: 1000,
        cachedTokens: 400,
        outputTokens: 50,
        totalTokens: 1050,
        providerCostMicros: 1800,
        costSource: "estimate",
      },
    });
    const debits =
      await shared.admin`select amount_micros from credit_ledger_entries where account_id=${scope.accountId} and source_id=${input.sourceId}`;
    if (billingMode === "stripe") {
      expect(settled.pricedCostMicros).toBeGreaterThan(0);
      expect(debits.map((row) => Number(row.amount_micros))).toEqual([-settled.pricedCostMicros]);
      expect(charges.completionKey).toBe(`credit:model_usage_debit:${input.sourceId}`);
    } else {
      expect(settled.pricedCostMicros).toBe(0);
      expect(debits).toHaveLength(0);
      expect(charges.completionKey).toBe(cost?.idempotencyKey);
    }
  },
  60_000,
);

test.each([{ prompt_tokens: 17, total_tokens: 17 }, null])(
  "an unpriced embedding never reports a guessed or zero price %#",
  async (usage) => {
    const scope = await caller();
    const { service } = embeddings(null, usage);
    await service.embed({ ...scope, request: { model, input: "query" } });
    const rows = await db.listUsageEvents(client.db, scope);
    expect(rows).toMatchObject([
      {
        eventType: "model.cost",
        quantity: 0,
        modelCall: {
          kind: "embedding",
          model,
          inputTokens: usage?.prompt_tokens ?? null,
          totalTokens: usage?.total_tokens ?? null,
          providerCostMicros: null,
          costSource: null,
        },
      },
    ]);
    expect(rows[0]).not.toHaveProperty("tenantLabel");
  },
  60_000,
);
