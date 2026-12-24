import { afterAll, expect, mock, test } from "bun:test";
import type { Settings } from "@opengeni/config";
import type { KnowledgeContext } from "@opengeni/db";
const serviceContext: KnowledgeContext = {
  accountId: "account",
  workspaceId: "workspace",
  actor: {
    kind: "service",
    principalKind: "service",
    subjectId: "service:knowledge",
    writeScopes: ["workspace"],
    settingsScopes: [],
    review: false,
  },
};
const list = mock(
  async (_db: unknown, _context: unknown, _request: unknown, _embedding?: unknown) => {
    if (failNextRetrieval) {
      failNextRetrieval = false;
      throw new Error("retrieval unavailable");
    }
    return { entries: [], nextCursor: null };
  },
);
let accountLocksHeld = 0;
let balance = 0;
let usedChunks = 0;
let queryRateBytes = 0;
let queryRateMicros = 0;
let failNextRetrieval = false;
let failSettlement = false;
let allowanceRefusal: Record<string, unknown> | null = null;
let creditPolicy: { allowCreditModels: boolean } | null = null;
const allowanceChecks = mock(async (_db: unknown, _input: unknown) => allowanceRefusal);
const debits = mock(async (_db: unknown, input: { amountMicros: number }) => {
  if (failSettlement) throw new Error("settlement unavailable");
  balance -= input.amountMicros;
  return { balance: { balanceMicros: balance }, debitedMicros: input.amountMicros };
});
const usage = mock(
  async (_db: unknown, _input: { quantity: number; eventType: string }) => undefined,
);
const unexpectedDbCall = (name: string) => () => {
  throw new Error(`Unexpected ${name} in knowledge fixture`);
};
mock.module("@opengeni/db", () => ({
  // The query embedding's usage recorder loads the settlement module; the
  // fixture embedder reports no provider requests, so none of it runs.
  CreditDebitAmountConflictError: class extends Error {},
  applyByokPlatformFeeDebit: unexpectedDbCall("applyByokPlatformFeeDebit"),
  creditDebitAttributionMetadata: unexpectedDbCall("creditDebitAttributionMetadata"),
  isStoredVerbatimAsLosslessJsonString: unexpectedDbCall("isStoredVerbatimAsLosslessJsonString"),
  settleSessionUsageReceipt: unexpectedDbCall("settleSessionUsageReceipt"),
  toolCreditUsage: unexpectedDbCall("toolCreditUsage"),
  toPostgresLosslessJson: unexpectedDbCall("toPostgresLosslessJson"),
  withRlsContext: unexpectedDbCall("withRlsContext"),
  listKnowledgeEntries: list,
  getSpendableCreditBalance: async () => ({ balanceMicros: balance }),
  applyCreditDebitAfterUse: debits,
  checkWorkspaceAllowance: allowanceChecks,
  creditDebitAttributionForTurn: async (_db: unknown, input: { turnId: string }) => ({
    kind: "turn",
    turnId: input.turnId,
    initiatingHumanSubjectId: "human:root",
  }),
  recordUsageEvent: usage,
  withKnowledgeQueryAccountLock: async (
    _db: unknown,
    _account: unknown,
    _workspace: unknown,
    fn: (db: unknown) => Promise<unknown>,
  ) => {
    accountLocksHeld++;
    try {
      return await fn(_db);
    } finally {
      accountLocksHeld--;
    }
  },
  isCodexBilledTurn: async () => false,
  // Knowledge queries run in the app unless an outer scope says otherwise.
  chargeBillingOrigin: (origin?: "app" | "api" | null) => origin ?? "app",
  SUBSCRIPTION_CORE_XAI_PROVIDER: "xai",
  // Knowledge queries and document indexing carry no inference model, so the
  // imported billing helper must never consult subscription-route funding.
  readSubscriptionCoreFunding: async () => {
    throw new Error("Unexpected subscription-route funding lookup in knowledge fixture");
  },
  // Knowledge queries make no own-key model call, so the imported billing
  // helpers must never read the own-key fee balance.
  getByokFeeSpendableBalance: async () => {
    throw new Error("Unexpected own-key fee balance read in knowledge fixture");
  },
  // Nor does it run on the person's own subscription, so the plan that
  // subscriptions need is never read either.
  getOrganizationPlanStanding: async () => {
    throw new Error("Unexpected own-subscription plan read in knowledge fixture");
  },
  getWorkspaceModelPolicy: async () => creditPolicy,
  sumUsageQuantity: async (_db: unknown, input: { eventType: string }) =>
    input.eventType === "document.query_embedding_bytes"
      ? queryRateBytes
      : input.eventType === "document.query_embedding_cost"
        ? queryRateMicros
        : usedChunks,
  countScheduledTasksForWorkspace: async () => 0,
  countWorkspacesForAccount: async () => 0,
  countActiveApiKeysForWorkspace: async () => 0,
  countActiveOrganizationApiKeysForAccount: async () => 0,
  // These workspaces are not EU-only; the EU paths are covered in
  // packages/core/test/side-feature-region.test.ts.
  isWorkspaceEuOnly: async () => false,
}));
const { searchKnowledgeEntries } = await import("./knowledge-search");
const { checkLimit } = await import("../billing/limits");
afterAll(() => mock.restore());
const unavailable = () => {
  throw new Error("embedding unavailable");
};
test("hybrid fallback keeps lexical recall and passes the exact scope and cursor", async () => {
  const result = await searchKnowledgeEntries(
    {} as never,
    {} as never,
    {
      query: "Acme renewal renew contract expiration renewal date",
      scope: "workspace",
      createdSince: "2026-10-01T00:00:00Z",
      cursor: "page-2",
    },
    unavailable,
  );
  expect(result.searchMode).toBe("keyword");
  expect(result.fallbackReason).toBe("provider_unavailable");
  expect(list.mock.calls.at(-1)?.[2]).toMatchObject({
    query: '"Acme" OR "renewal" OR "renew" OR "contract" OR "expiration" OR "date"',
    mode: "keyword",
    scope: "workspace",
    createdSince: "2026-10-01T00:00:00Z",
    cursor: "page-2",
  });
});
test("a host without an embedder keeps the hybrid keyword fallback and refuses vector mode", async () => {
  // Gateways built without an embedder resolve none; that sends nothing and
  // answers like any unavailable provider, outside EU as before.
  const none = () => undefined as never;
  const result = await searchKnowledgeEntries(
    {} as never,
    serviceContext,
    { query: "Acme renewal" },
    none,
  );
  expect(result.searchMode).toBe("keyword");
  expect(result.fallbackReason).toBe("provider_unavailable");
  await expect(
    searchKnowledgeEntries({} as never, serviceContext, { query: "Acme", mode: "vector" }, none),
  ).rejects.toThrow("Knowledge query embedder is unavailable");
});
test("keyword and explicit search syntax remain unchanged", async () => {
  for (const query of ['"Acme renewal"', "Acme -expired", "Acme OR renewal"]) {
    await searchKnowledgeEntries({} as never, {} as never, { query }, unavailable);
    expect(list.mock.calls.at(-1)?.[2]).toMatchObject({ query });
  }
  await searchKnowledgeEntries(
    {} as never,
    {} as never,
    { query: "Acme renewal", mode: "keyword" },
    unavailable,
  );
  expect(list.mock.calls.at(-1)?.[2]).toMatchObject({ query: "Acme renewal", mode: "keyword" });
});

test("paid vector queries check funding, debit post-use, and preserve hybrid keyword fallback", async () => {
  const settings = {
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "credits",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
  } as Settings;
  const context = serviceContext;
  let embedded = 0;
  const provider = () =>
    ({
      model: "test",
      dimensions: 3,
      embedQuery: async () => {
        embedded++;
        return [1, 0, 0];
      },
    }) as never;
  balance = 0;
  const unfunded = await searchKnowledgeEntries(
    {} as never,
    context,
    { query: "paid" },
    provider,
    settings,
  );
  expect(unfunded.searchMode).toBe("keyword");
  expect(unfunded.fallbackReason).toBe("awaiting_funding");
  await expect(
    searchKnowledgeEntries(
      {} as never,
      context,
      { query: "paid", mode: "vector" },
      provider,
      settings,
    ),
  ).rejects.toMatchObject({ code: "knowledge_vector_funding_required" });
  expect(embedded).toBe(0);
  balance = 1;
  const paid = await searchKnowledgeEntries(
    {} as never,
    context,
    { query: "paid", mode: "vector" },
    provider,
    settings,
  );
  expect(paid.searchMode).toBe("vector");
  expect(embedded).toBe(1);
  expect(debits.mock.calls.at(-1)?.[1]).toMatchObject({
    amountMicros: 4,
    sourceType: "knowledge_query",
  });
  expect(balance).toBe(-3);
  const priorUsage = usage.mock.calls.length;
  await searchKnowledgeEntries(
    {} as never,
    context,
    { query: "paid", mode: "keyword" },
    provider,
    settings,
  );
  expect(embedded).toBe(1);
  expect(usage.mock.calls.length).toBe(priorUsage);
});

test("credits turned off falls back to keyword search and refuses vector before the provider", async () => {
  const settings = {
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "credits",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
  } as Settings;
  let embedded = 0;
  const provider = () =>
    ({
      model: "test",
      dimensions: 3,
      embedQuery: async () => {
        embedded++;
        return [1, 0, 0];
      },
    }) as never;
  balance = 1_000_000;
  creditPolicy = { allowCreditModels: false };
  const priorDebits = debits.mock.calls.length;
  const priorUsage = usage.mock.calls.length;
  try {
    const hybrid = await searchKnowledgeEntries(
      {} as never,
      serviceContext,
      { query: "paid" },
      provider,
      settings,
    );
    expect(hybrid.searchMode).toBe("keyword");
    expect(hybrid.fallbackReason).toBe("credits_disabled");
    await expect(
      searchKnowledgeEntries(
        {} as never,
        serviceContext,
        { query: "paid", mode: "vector" },
        provider,
        settings,
      ),
    ).rejects.toMatchObject({ code: "knowledge_vector_credits_disabled" });
    // Keyword pagination keeps working instead of the paid-cursor rejection.
    const nextPage = await searchKnowledgeEntries(
      {} as never,
      serviceContext,
      { query: "paid", cursor: "keyword-cursor" },
      provider,
      settings,
    );
    expect(nextPage.fallbackReason).toBe("credits_disabled");
    expect(embedded).toBe(0);
    expect(debits.mock.calls.length).toBe(priorDebits);
    expect(usage.mock.calls.length).toBe(priorUsage);
    creditPolicy = { allowCreditModels: true };
    const paid = await searchKnowledgeEntries(
      {} as never,
      serviceContext,
      { query: "paid", mode: "vector" },
      provider,
      settings,
    );
    expect(paid.searchMode).toBe("vector");
    expect(embedded).toBe(1);
    expect(debits.mock.calls.length).toBe(priorDebits + 1);
  } finally {
    creditPolicy = null;
  }
});

test("credits turned off leaves unpriced query embeddings untouched", async () => {
  creditPolicy = { allowCreditModels: false };
  try {
    const result = await searchKnowledgeEntries(
      {} as never,
      serviceContext,
      { query: "free", mode: "vector" },
      () => ({ model: "test", dimensions: 3, embedQuery: async () => [1, 0, 0] }) as never,
      {
        documentEmbeddingProvider: "deterministic",
        documentEmbeddingBillingMode: "credits",
      } as Settings,
    );
    expect(result.searchMode).toBe("vector");
  } finally {
    creditPolicy = null;
  }
});

test("shadow query usage meters bytes without checking or consuming credits", async () => {
  const settings = {
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "shadow",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
  } as Settings;
  balance = 0;
  const before = debits.mock.calls.length;
  const found = await searchKnowledgeEntries(
    {} as never,
    serviceContext,
    { query: "é", mode: "vector" },
    () => ({ model: "test", dimensions: 3, embedQuery: async () => [1, 0, 0] }) as never,
    settings,
  );
  expect(found.searchMode).toBe("vector");
  expect(usage.mock.calls.at(-1)?.[1]).toMatchObject({
    quantity: 2,
    eventType: "document.query_embedding_bytes",
  });
  expect(debits.mock.calls.length).toBe(before);
});

test("paid queries attribute exact turns or verified humans, never service/API-key subjects", async () => {
  const settings = {
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "credits",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
  } as Settings;
  const actors: KnowledgeContext["actor"][] = [
    {
      kind: "agent",
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    },
    {
      kind: "human",
      principalKind: "human_session",
      subjectId: "human:frozen",
      writeScopes: ["workspace"],
      settingsScopes: ["workspace"],
      review: true,
    },
    {
      ...serviceContext.actor,
      principalKind: "api_key",
      subjectId: "api-key:not-human",
    } as KnowledgeContext["actor"],
    serviceContext.actor,
  ];
  for (const actor of actors) {
    balance = 100;
    await searchKnowledgeEntries(
      {} as never,
      { ...serviceContext, actor },
      { query: "paid", mode: "vector" },
      () => ({ model: "test", dimensions: 3, embedQuery: async () => [1, 0, 0] }) as never,
      settings,
    );
    const debit = debits.mock.calls.at(-1)?.[1] as unknown as {
      metadata: Record<string, unknown>;
    };
    expect(debit.metadata).toEqual({
      model: "test",
      bytes: 4,
      ...(actor.kind === "agent"
        ? { turnId: actor.turnId }
        : actor.kind === "human"
          ? { initiatingHumanSubjectId: actor.subjectId }
          : {}),
    });
    const receipt = usage.mock.calls.at(-1)?.[1] as unknown as {
      eventType: string;
      sourceResourceId: string;
      initiatorContext: { creditDebitAttribution: Record<string, unknown> };
    };
    expect(receipt.eventType).toBe("document.query_embedding_cost");
    expect(receipt.initiatorContext.creditDebitAttribution).toEqual(
      actor.kind === "agent"
        ? { kind: "turn", turnId: actor.turnId, initiatingHumanSubjectId: "human:root" }
        : actor.kind === "human"
          ? { kind: "human", initiatingHumanSubjectId: actor.subjectId }
          : { kind: "service" },
    );
  }
});

test("paid query checks the frozen root human allowance before provider use", async () => {
  const settings = {
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "credits",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
  } as Settings;
  let calls = 0;
  const context: KnowledgeContext = {
    ...serviceContext,
    actor: {
      kind: "agent",
      sessionId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
    },
  };
  balance = 100;
  const before = debits.mock.calls.length;
  allowanceRefusal = {
    code: "allowance_exhausted",
    scope: "member",
    subjectId: "human:root",
    resetsAt: null,
    message: "Member allowance exhausted",
  };
  const provider = () =>
    ({
      model: "test",
      dimensions: 3,
      embedQuery: async () => {
        calls++;
        return [1, 0, 0];
      },
    }) as never;
  try {
    const hybrid = await searchKnowledgeEntries(
      {} as never,
      context,
      { query: "paid" },
      provider,
      settings,
    );
    expect(hybrid).toMatchObject({ searchMode: "keyword", fallbackReason: "quota" });
    await expect(
      searchKnowledgeEntries(
        {} as never,
        context,
        { query: "paid", mode: "vector" },
        provider,
        settings,
      ),
    ).rejects.toMatchObject({ code: "allowance_exhausted", subjectId: "human:root" });
    expect(allowanceChecks.mock.calls.at(-1)?.[1]).toMatchObject({ subjectId: "human:root" });
    expect(calls).toBe(0);
    expect(debits.mock.calls.length).toBe(before);
  } finally {
    allowanceRefusal = null;
  }
});

test("paid query does not debit when vector retrieval fails after embedding", async () => {
  const settings = {
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "credits",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
  } as Settings;
  balance = 1;
  const debitsBefore = debits.mock.calls.length;
  failNextRetrieval = true;
  await expect(
    searchKnowledgeEntries(
      {} as never,
      serviceContext,
      { query: "paid", mode: "vector" },
      () => ({ model: "test", dimensions: 3, embedQuery: async () => [1, 0, 0] }) as never,
      settings,
    ),
  ).rejects.toThrow("retrieval unavailable");
  expect(debits.mock.calls.length).toBe(debitsBefore);
});

test("query debit preserves initiating human when its caller context changes during provider work", async () => {
  const context: KnowledgeContext = {
    ...serviceContext,
    actor: {
      kind: "human",
      principalKind: "human_session",
      subjectId: "human:original",
      writeScopes: ["workspace"],
      settingsScopes: ["workspace"],
      review: true,
    },
  };
  balance = 100;
  await searchKnowledgeEntries(
    {} as never,
    context,
    { query: "paid", mode: "vector" },
    () =>
      ({
        model: "test",
        dimensions: 3,
        embedQuery: async () => {
          context.actor = serviceContext.actor;
          return [1, 0, 0];
        },
      }) as never,
    {
      documentEmbeddingProvider: "openai",
      documentEmbeddingBillingMode: "credits",
      documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
    } as Settings,
  );
  expect(debits.mock.calls.at(-1)?.[1]).toMatchObject({
    metadata: { initiatingHumanSubjectId: "human:original" },
  });
  expect(usage.mock.calls.at(-1)?.[1]).toMatchObject({
    initiatorContext: {
      creditDebitAttribution: { kind: "human", initiatingHumanSubjectId: "human:original" },
    },
  });
});

test("paid semantic pagination fails closed before provider use", async () => {
  let embedded = 0;
  const before = debits.mock.calls.length;
  await expect(
    searchKnowledgeEntries(
      {} as never,
      serviceContext,
      { query: "paid", mode: "vector", cursor: "next-page" },
      () =>
        ({
          model: "test",
          dimensions: 3,
          embedQuery: async () => {
            embedded++;
            return [1, 0, 0];
          },
        }) as never,
      {
        documentEmbeddingProvider: "openai",
        documentEmbeddingBillingMode: "credits",
        documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
      } as Settings,
    ),
  ).rejects.toThrow("pagination is unavailable");
  expect(embedded).toBe(0);
  expect(debits.mock.calls.length).toBe(before);
});

test("paid query rate ceiling falls back for hybrid and rejects vector without using the provider", async () => {
  queryRateBytes = 64 * 1024;
  balance = 1;
  let embedded = 0;
  const provider = () =>
    ({
      model: "test",
      dimensions: 3,
      embedQuery: async () => {
        embedded++;
        return [1, 0, 0];
      },
    }) as never;
  const settings = {
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "credits",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
  } as Settings;
  try {
    expect(
      (
        await searchKnowledgeEntries(
          {} as never,
          serviceContext,
          { query: "paid" },
          provider,
          settings,
        )
      ).searchMode,
    ).toBe("keyword");
    await expect(
      searchKnowledgeEntries(
        {} as never,
        serviceContext,
        { query: "paid", mode: "vector" },
        provider,
        settings,
      ),
    ).rejects.toThrow("rate limit reached");
    expect(embedded).toBe(0);
  } finally {
    queryRateBytes = 0;
  }
});

test("concurrent paid queries hold no account lock while embedding and share the rate ceiling", async () => {
  balance = 1_000_000;
  const text = "a".repeat(1_000);
  // Room for two of these queries, not three.
  queryRateBytes = 64 * 1024 - 2_500;
  let answer!: () => void;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const heldWhileEmbedding: number[] = [];
  const provider = () =>
    ({
      model: "test",
      dimensions: 3,
      embedQuery: async () => {
        await answered;
        heldWhileEmbedding.push(accountLocksHeld);
        return [1, 0, 0];
      },
    }) as never;
  const settings = {
    documentEmbeddingProvider: "openai",
    documentEmbeddingBillingMode: "credits",
    documentEmbeddingRateMicrosPerMillionBytes: 1_000,
  } as Settings;
  const search = () =>
    searchKnowledgeEntries({} as never, serviceContext, { query: text }, provider, settings);
  try {
    const running = [search(), search(), search()];
    await Bun.sleep(20);
    answer();
    const modes = (await Promise.all(running)).map((result) => result.searchMode);
    expect(modes.sort()).toEqual(["hybrid", "hybrid", "keyword"]);
    expect(heldWhileEmbedding).toEqual([0, 0]);
    // Settled queries give their reservation back.
    expect((await search()).searchMode).toBe("hybrid");
  } finally {
    queryRateBytes = 0;
  }
});

test("paid micro-cost ceiling blocks repeated tiny queries before embedding", async () => {
  balance = 1;
  queryRateMicros = 10_000;
  let embedded = 0;
  try {
    const result = await searchKnowledgeEntries(
      {} as never,
      serviceContext,
      { query: "tiny" },
      () =>
        ({
          model: "test",
          dimensions: 3,
          embedQuery: async () => {
            embedded++;
            return [1, 0, 0];
          },
        }) as never,
      {
        documentEmbeddingProvider: "openai",
        documentEmbeddingBillingMode: "credits",
        documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
      } as Settings,
    );
    expect(result.searchMode).toBe("keyword");
    expect(embedded).toBe(0);
  } finally {
    queryRateMicros = 0;
  }
});

test("paid settlement failure propagates without a fallback", async () => {
  balance = 1;
  failSettlement = true;
  const before = list.mock.calls.length;
  try {
    await expect(
      searchKnowledgeEntries(
        {} as never,
        serviceContext,
        { query: "paid" },
        () => ({ model: "test", dimensions: 3, embedQuery: async () => [1, 0, 0] }) as never,
        {
          documentEmbeddingProvider: "openai",
          documentEmbeddingBillingMode: "credits",
          documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
        } as Settings,
      ),
    ).rejects.toThrow("settlement unavailable");
    expect(list.mock.calls.length).toBe(before + 1);
  } finally {
    failSettlement = false;
  }
});

test("deterministic embeddings remain unpriced even with credits mode selected", async () => {
  balance = 0;
  const before = debits.mock.calls.length;
  const found = await searchKnowledgeEntries(
    {} as never,
    serviceContext,
    { query: "local", mode: "vector" },
    () => ({ model: "local", dimensions: 3, embedQuery: async () => [1, 0, 0] }) as never,
    {
      documentEmbeddingProvider: "deterministic",
      documentEmbeddingBillingMode: "credits",
      documentEmbeddingRateMicrosPerMillionBytes: 1_000_000,
    } as Settings,
  );
  expect(found.searchMode).toBe("vector");
  expect(debits.mock.calls.length).toBe(before);
});

test("unpriced document source admission ignores zero credits but preserves the monthly chunk quota", async () => {
  balance = 0;
  usedChunks = 1;
  const deps = {
    db: {} as never,
    settings: {
      billingMode: "stripe",
      usageLimitsMode: "static",
      staticUsageLimitsJson: JSON.stringify({ maxDocumentIndexedChunksPerWorkspace: 2 }),
    } as Settings,
  };
  expect(
    await checkLimit(deps, {
      accountId: "account",
      workspaceId: "workspace",
      action: "document:index",
      quantity: 0,
    }),
  ).toMatchObject({ allowed: true });
  usedChunks = 2;
  expect(
    await checkLimit(deps, {
      accountId: "account",
      workspaceId: "workspace",
      action: "document:index",
      quantity: 1,
    }),
  ).toMatchObject({ allowed: false, code: "max_document_indexed_chunks_per_workspace" });
});
