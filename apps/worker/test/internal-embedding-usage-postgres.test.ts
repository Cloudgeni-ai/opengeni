import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { UsageEvent } from "@opengeni/contracts";
import { recordInternalEmbeddingRequest, searchKnowledgeEntries } from "@opengeni/core";
import { createDb, listUsageEvents, saveKnowledgeEntry, type KnowledgeContext } from "@opengeni/db";
import { OpenAIEmbeddingProvider, type DocumentServices } from "@opengeni/documents";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { testSettings } from "@opengeni/testing/settings";
import { configuredToolMeaningRanker } from "../src/activities/agent-turn/tool-discovery";
import { createKnowledgeIndexingActivities } from "../src/activities/knowledge-indexing";
import type { ControlActivityServices } from "../src/activities/types";

// Opengeni's own embedding requests (indexing Knowledge, embedding a
// Knowledge query, ranking tools) are billed by the provider like a caller's
// request, so each one leaves a reporting-only model.cost record with what
// the provider reported, and never a charge.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;
const fixtureAccounts: string[] = [];
beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("internal-embedding-usage");
  if (!acquired) throw new Error("Internal embedding usage verification requires PostgreSQL");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 6 });
}, 900_000);
afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 180_000);
afterEach(async () => {
  for (const accountId of fixtureAccounts.splice(0)) {
    await shared.admin`DELETE FROM managed_accounts WHERE id=${accountId}`;
  }
});

const VECTOR = Buffer.from(new Float32Array([1, 0, 0]).buffer).toString("base64");

/** A provider that answers every request and reports 5 tokens per text. */
function provider() {
  const requests: string[][] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const body = (await request.json()) as { input: string[] };
      requests.push(body.input);
      return Response.json({
        object: "list",
        data: body.input.map((_text, index) => ({ object: "embedding", index, embedding: VECTOR })),
        model: "embedding-test",
        usage: { prompt_tokens: body.input.length * 5, total_tokens: body.input.length * 5 },
      });
    },
  });
  const embedder = new OpenAIEmbeddingProvider({
    apiKey: "test-key",
    baseURL: `http://127.0.0.1:${server.port}/v1`,
    model: "embedding-test",
    dimensions: 3,
  });
  return { embedder, requests, server };
}

async function workspace() {
  const accountId = crypto.randomUUID(),
    workspaceId = crypto.randomUUID();
  fixtureAccounts.push(accountId);
  await shared.admin`INSERT INTO managed_accounts(id,name) VALUES(${accountId},'Usage account')`;
  await shared.admin`INSERT INTO workspaces(id,account_id,name) VALUES(${workspaceId},${accountId},'Usage workspace')`;
  return { accountId, workspaceId };
}

/** The records are written off the request path; wait for the expected count. */
async function internalRecords(scope: { accountId: string; workspaceId: string }, count: number) {
  let rows: UsageEvent[] = [];
  for (let attempt = 0; attempt < 200; attempt++) {
    rows = (await listUsageEvents(client.db, scope))
      .filter((row) => row.eventType === "model.cost")
      .map((row) => UsageEvent.parse(row))
      .filter((row) => row.modelCall?.purpose !== undefined);
    if (rows.length >= count) break;
    await Bun.sleep(10);
  }
  return rows;
}

const settings = testSettings({
  billingMode: "none",
  usageLimitsMode: "none",
  documentEmbeddingProvider: "openai",
  knowledgeIndexPassBudgetMs: 0,
  knowledgeIndexMaxChunksPerMinute: 0,
});

test("indexing and a Knowledge query each record every provider request", async () => {
  const scope = await workspace();
  const context: KnowledgeContext = {
    ...scope,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId: "user:knowledge-owner",
      writeScopes: ["personal", "workspace"],
      settingsScopes: ["personal"],
      review: true,
    },
  };
  await saveKnowledgeEntry(client.db, context, {
    operationId: crypto.randomUUID(),
    entryId: crypto.randomUUID(),
    expectedVersion: 0,
    scope: "personal",
    entry: {
      kind: "source",
      title: "Supply agreement",
      content: "A supply agreement for purchasing parts.",
      source: { kind: "manual", externalId: "supply", retention: "full_text" },
    },
  });
  const { embedder, requests, server } = provider();
  try {
    const worker = createKnowledgeIndexingActivities(
      async () =>
        ({
          db: client.db,
          settings,
          observability: {
            warn: () => undefined,
            incrementCounter: () => undefined,
            setGauge: () => undefined,
          },
        }) as unknown as ControlActivityServices,
      async () => ({ embedder }) as unknown as DocumentServices,
    );
    expect((await worker.indexKnowledge()).completed).toBe(1);
    expect(requests).toHaveLength(1);
    const indexed = await internalRecords(scope, 1);
    expect(indexed).toHaveLength(1);
    const texts = requests[0]!.length;
    expect(indexed[0]).toMatchObject({
      eventType: "model.cost",
      quantity: 0,
      sourceResourceType: "model_response",
      modelCall: {
        kind: "embedding",
        purpose: "knowledge_indexing",
        model: "embedding-test",
        inputTokens: texts * 5,
        outputTokens: 0,
        totalTokens: texts * 5,
        // No reviewed rate for this model at this endpoint: unknown, not 0.
        providerCostMicros: null,
      },
    });

    const found = await searchKnowledgeEntries(
      client.db,
      context,
      { query: "purchasing", mode: "vector" },
      () => embedder,
      settings,
    );
    expect(found.searchMode).toBe("vector");
    const all = await internalRecords(scope, 2);
    expect(all).toHaveLength(2);
    expect(all.find((row) => row.modelCall?.purpose === "knowledge_search")).toMatchObject({
      modelCall: { kind: "embedding", inputTokens: 5, outputTokens: 0 },
    });
    // Each request is its own source; nothing is charged or capped.
    expect(new Set(all.map((row) => row.sourceResourceId)).size).toBe(2);
    const ledger =
      await shared.admin`SELECT id FROM credit_ledger_entries WHERE account_id=${scope.accountId}`;
    expect(ledger).toHaveLength(0);
    const tokens =
      await shared.admin`SELECT id FROM usage_events WHERE account_id=${scope.accountId} AND event_type='model.tokens'`;
    expect(tokens).toHaveLength(0);
  } finally {
    server.stop(true);
  }
});

test("tool search records its query and tool-vector requests for the run's workspace", async () => {
  const scope = await workspace();
  const { embedder, requests, server } = provider();
  try {
    const ranker = configuredToolMeaningRanker({
      // Its own embedding space, so no other test's cached tool vectors.
      settings: testSettings({
        documentEmbeddingProvider: "openai",
        documentEmbeddingModel: `tool-space-${crypto.randomUUID()}`,
      }),
      embedder: () => embedder,
      usage: { db: client.db, ...scope },
    })!;
    const tools = [
      { type: "function", name: "mcp_a__calendar_list", description: "List calendar events." },
      { type: "function", name: "mcp_a__files_list", description: "List files." },
    ] as never[];
    const signal = AbortSignal.timeout(2_000);
    await ranker({ queries: ["my calendar"], tools, signal });
    for (let i = 0; i < 100 && requests.length < 2; i++) await Bun.sleep(10);
    const rows = await internalRecords(scope, requests.length);
    expect(rows.length).toBe(requests.length);
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.modelCall).toMatchObject({ kind: "embedding", purpose: "tool_search" });
    }
  } finally {
    server.stop(true);
  }
});

test("a reviewed embedding model is estimated at its deployment type; no report is unknown", async () => {
  const scope = await workspace();
  const priced = testSettings({ billingMode: "none", usageLimitsMode: "none" });
  const usage = {
    model: "text-embedding-3-large",
    endpoint: "https://resource.openai.azure.com/openai/v1",
    inputs: 1,
  };
  await recordInternalEmbeddingRequest(
    {
      db: client.db,
      settings: priced,
      ...scope,
      purpose: "knowledge_indexing",
      processingResidency: { geography: "eu", deploymentType: "azure_data_zone", regions: [] },
    },
    { ...usage, inputTokens: 1_000_000, totalTokens: 1_000_000 },
  );
  await recordInternalEmbeddingRequest(
    { db: client.db, settings: priced, ...scope, purpose: "knowledge_search" },
    { ...usage, inputTokens: null, totalTokens: null },
  );
  const rows = await internalRecords(scope, 2);
  expect(rows.find((row) => row.modelCall?.purpose === "knowledge_indexing")).toMatchObject({
    modelCall: {
      inputTokens: 1_000_000,
      // $0.13 per million at the Global rate, plus 10% for an EU Data Zone.
      providerCostMicros: 143_000,
      costSource: "estimate",
    },
  });
  expect(rows.find((row) => row.modelCall?.purpose === "knowledge_search")).toMatchObject({
    modelCall: { inputTokens: null, totalTokens: null, providerCostMicros: null, costSource: null },
  });
});
