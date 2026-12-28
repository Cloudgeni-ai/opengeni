import { afterAll, expect, mock, test } from "bun:test";
import type { CreditDebitAttribution } from "@opengeni/db";
import type { ControlActivityServices } from "../src/activities/types";

let attribution: CreditDebitAttribution = { kind: "service" };
let refusal: { message: string } | null = null;
const debit = mock(async (_db: unknown, _input: unknown) => undefined);
const preflight = mock(async (_db: unknown, _input: unknown) => refusal);
const defer = mock(async () => undefined);
let locksHeld = 0;
let locksHeldWhileEmbedding = -1;
/** Reads of the claimed job until its lease belongs to another worker. */
let readsUntilTakenOver = Number.POSITIVE_INFINITY;
const embed = mock(async () => {
  locksHeldWhileEmbedding = locksHeld;
  return [[1, 0, 0]];
});
const spendable = mock(async (..._args: unknown[]) => ({ balanceMicros: 100 }));

// mock.module is process-wide and survives mock.restore(). Each replacement
// below is active only while this file runs; afterwards, later files in the
// same worker process call the real implementation again.
let active = true;
type AnyFunction = (...args: unknown[]) => unknown;
function scoped(real: Record<string, unknown>, fakes: Record<string, unknown>) {
  const replacements: Record<string, unknown> = {};
  for (const [name, fake] of Object.entries(fakes)) {
    const original = real[name];
    replacements[name] = (...args: unknown[]) =>
      active || typeof original !== "function"
        ? (fake as AnyFunction)(...args)
        : (original as AnyFunction)(...args);
  }
  return replacements;
}
let embeddingRouteAllowed = true;
const realCore: Record<string, unknown> = { ...(await import("@opengeni/core")) };
const realDocuments: Record<string, unknown> = { ...(await import("@opengeni/documents")) };
const realDb: Record<string, unknown> = { ...(await import("@opengeni/db")) };
mock.module("@opengeni/core", () =>
  scoped(realCore, {
    paidDocumentEmbedding: () => true,
    documentEmbeddingCostMicros: () => 20,
    workspaceCreditsDisabled: async () => false,
    // EU-only inference: the embedding route may run unless a test says not.
    sideFeatureAllowedForWorkspace: async () => embeddingRouteAllowed,
  }),
);
mock.module("@opengeni/documents", () =>
  scoped(realDocuments, {
    knowledgeIndexChunks: function* () {
      yield { index: 0, field: "content", start: 0, end: 4, text: "test", embeddingInput: "test" };
    },
  }),
);
mock.module("@opengeni/db", () =>
  scoped(realDb, {
    claimKnowledgeIndexJobs: async () => [
      {
        accountId: "account",
        revisionId: "revision",
        generation: 1,
        model: "embedding",
        billingAttribution: attribution,
      },
    ],
    readKnowledgeIndexSource: async () =>
      readsUntilTakenOver-- > 0
        ? { billingWorkspaceId: "workspace", nextIndex: 0, entry: {} }
        : null,
    withWorkspaceUsageLock: async (
      _db: unknown,
      _workspace: string,
      fn: (db: unknown) => Promise<unknown>,
    ) => {
      locksHeld++;
      try {
        return await fn(_db);
      } finally {
        locksHeld--;
      }
    },
    freezeKnowledgeIndexBillingMode: async () => ({
      mode: "credits",
      rateMicrosPerMillionBytes: 1,
    }),
    getSpendableCreditBalance: spendable,
    // The billing record's own origin; the real one reads a turn's in PostgreSQL.
    billingOriginForAttribution: async (
      _db: unknown,
      input: { attribution?: CreditDebitAttribution | null },
    ) =>
      input.attribution && input.attribution.kind !== "unknown"
        ? (input.attribution.billingOrigin ?? "app")
        : "app",
    checkWorkspaceAllowance: preflight,
    guardPaidKnowledgeIndexPublication: async () => "published",
    appendKnowledgeIndexChunks: async () => ({ status: "running" }),
    recordUsageEvent: async () => undefined,
    applyCreditDebitAfterUse: debit,
    completeKnowledgeIndexJob: async () => ({ status: "ready" }),
    continueKnowledgeIndexJob: async () => undefined,
    deferKnowledgeIndexJob: defer,
    waitKnowledgeIndexForFunding: async () => undefined,
    sumUsageQuantity: async () => 0,
    knowledgeIndexBillingActivationTime: async () => new Date(),
    creditDebitAttributionMetadata: (value: CreditDebitAttribution) =>
      value.kind === "turn"
        ? {
            turnId: value.turnId,
            ...(value.initiatingHumanSubjectId
              ? { initiatingHumanSubjectId: value.initiatingHumanSubjectId }
              : {}),
          }
        : value.kind === "human"
          ? { initiatingHumanSubjectId: value.initiatingHumanSubjectId }
          : {},
  }),
);
const { createKnowledgeIndexingActivities } = await import("../src/activities/knowledge-indexing");
afterAll(() => {
  active = false;
  mock.restore();
});

function worker() {
  return createKnowledgeIndexingActivities(
    async () =>
      ({
        db: {},
        settings: {
          documentEmbeddingProvider: "openai",
          documentEmbeddingBillingMode: "credits",
          documentEmbeddingCreditsActivatedAt: "2026-01-01T00:00:00Z",
          usageLimitsMode: "none",
          // The mocked claim never runs dry; one round per pass, with no
          // chunk rate to wait for.
          knowledgeIndexPassBudgetMs: 0,
          knowledgeIndexMaxChunksPerMinute: 0,
        },
        observability: {
          warn: () => undefined,
          incrementCounter: () => undefined,
          setGauge: () => undefined,
        },
      }) as unknown as ControlActivityServices,
    async () => ({ embedder: { model: "embedding", dimensions: 3, embedMany: embed } }) as never,
  );
}

test("index debit/preflight reuse claimed frozen initiator, never the async worker or latest session", async () => {
  const turnId = crypto.randomUUID();
  for (const [value, human, metadata] of [
    [
      { kind: "turn", turnId, initiatingHumanSubjectId: "human:root" },
      "human:root",
      { turnId, initiatingHumanSubjectId: "human:root" },
    ],
    [
      { kind: "human", initiatingHumanSubjectId: "human:upload" },
      "human:upload",
      { initiatingHumanSubjectId: "human:upload" },
    ],
    [{ kind: "service" }, null, {}],
  ] as const) {
    attribution = value;
    expect((await worker().indexKnowledge()).completed).toBe(1);
    expect(preflight.mock.calls.at(-1)?.[1]).toMatchObject({ subjectId: human });
    expect(debit.mock.calls.at(-1)?.[1]).toMatchObject({
      metadata: { ...metadata, model: "embedding", bytes: 4, chunks: 1 },
    });
  }
});

test("a document added with an API key is indexed on credits", async () => {
  attribution = { kind: "service", billingOrigin: "api" };
  expect((await worker().indexKnowledge()).completed).toBe(1);
  expect(spendable.mock.calls.at(-1)?.[5]).toBe("api");
  attribution = { kind: "human", initiatingHumanSubjectId: "human:root" };
  expect((await worker().indexKnowledge()).completed).toBe(1);
  expect(spendable.mock.calls.at(-1)?.[5]).toBe("app");
});

test("unknown attribution and exhausted allowance defer before paid provider use", async () => {
  const calls = embed.mock.calls.length;
  const debits = debit.mock.calls.length;
  attribution = { kind: "unknown" };
  expect((await worker().indexKnowledge()).deferred).toBe(1);
  attribution = { kind: "human", initiatingHumanSubjectId: "human:root" };
  refusal = { message: "Member allowance exhausted" };
  try {
    expect((await worker().indexKnowledge()).deferred).toBe(1);
    expect(embed.mock.calls.length).toBe(calls);
    expect(debit.mock.calls.length).toBe(debits);
    expect(defer).toHaveBeenCalled();
  } finally {
    refusal = null;
  }
});

test("an EU-only workspace without an EU embedding route defers before any text is sent", async () => {
  const calls = embed.mock.calls.length;
  const debits = debit.mock.calls.length;
  attribution = { kind: "human", initiatingHumanSubjectId: "human:root" };
  embeddingRouteAllowed = false;
  try {
    expect((await worker().indexKnowledge()).deferred).toBe(1);
    expect(embed.mock.calls.length).toBe(calls);
    expect(debit.mock.calls.length).toBe(debits);
  } finally {
    embeddingRouteAllowed = true;
  }
  expect((await worker().indexKnowledge()).completed).toBe(1);
  expect(embed.mock.calls.length).toBe(calls + 1);
});

test("no usage lock is held while embedding, and a job taken over meanwhile is neither stored nor charged", async () => {
  attribution = { kind: "human", initiatingHumanSubjectId: "human:root" };
  const debits = debit.mock.calls.length;
  // The first read and the gates' read; the settlement finds the lease gone.
  readsUntilTakenOver = 2;
  try {
    const result = await worker().indexKnowledge();
    expect(result).toMatchObject({ completed: 0, unavailable: 1 });
    expect(locksHeldWhileEmbedding).toBe(0);
    expect(debit.mock.calls.length).toBe(debits);
  } finally {
    readsUntilTakenOver = Number.POSITIVE_INFINITY;
  }
});
