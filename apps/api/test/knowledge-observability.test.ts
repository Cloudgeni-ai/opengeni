import { describe, expect, test } from "bun:test";
import type { KnowledgeEntryListResponse } from "@opengeni/contracts";
import {
  KnowledgeVectorCreditsDisabledError,
  KnowledgeVectorFundingError,
  KnowledgeVectorQueryRejectedError,
} from "@opengeni/core";
import type { AllowanceExhausted } from "@opengeni/db";
import { sideFeatureRegionRestrictedError } from "@opengeni/runtime/model-call";
import { z } from "zod";
import {
  knowledgeSearchResultBucket,
  observeKnowledgeRead,
  observeKnowledgeSearch,
  type KnowledgeMetricsSink,
} from "../src/knowledge-observability";

type Call = { name: string; labels?: Record<string, string>; value?: number };

function recorder() {
  const calls: Call[] = [];
  const sink = {
    incrementCounter: (input: Call) => void calls.push(input),
    observeHistogram: (input: Call) => void calls.push(input),
  } as unknown as KnowledgeMetricsSink;
  return { calls, sink };
}

const SECRET_QUERY = "acme renewal terms 2031";
const ENTRY_ID = "5f0c1b1e-2f0a-4c55-9a51-0d6a3b2f7c11";

function page(
  count: number,
  extra: Partial<KnowledgeEntryListResponse> = {},
): KnowledgeEntryListResponse {
  return {
    // Only the row count is read; the rows carry an id and a title on purpose.
    entries: Array.from({ length: count }, () => ({
      id: ENTRY_ID,
      revision: { title: "Acme master agreement" },
    })) as unknown as KnowledgeEntryListResponse["entries"],
    nextCursor: null,
    ...extra,
  };
}

describe("Knowledge observability", () => {
  test("buckets result counts as 0, 1 to 4, and 5 or more", () => {
    expect([0, 1, 4, 5, 50].map(knowledgeSearchResultBucket)).toEqual([
      "0",
      "1-4",
      "1-4",
      "5+",
      "5+",
    ]);
  });

  test("counts a completed search by surface, mode used, fallback reason and bucket", async () => {
    const { calls, sink } = recorder();
    const result = page(3, { searchMode: "keyword", fallbackReason: "provider_unavailable" });
    const returned = await observeKnowledgeSearch(
      sink,
      "mcp",
      { query: SECRET_QUERY },
      async () => result,
    );
    expect(returned).toBe(result);
    expect(calls).toEqual([
      expect.objectContaining({
        name: "opengeni_knowledge_searches_total",
        labels: {
          surface: "mcp",
          mode: "keyword",
          fallback_reason: "provider_unavailable",
          results: "1-4",
        },
      }),
      expect.objectContaining({
        name: "opengeni_knowledge_search_duration_seconds",
        labels: { surface: "mcp", mode: "keyword" },
      }),
    ]);
    expect(calls[1]!.value).toBeGreaterThanOrEqual(0);
  });

  test("reports no fallback as none and keeps the contract's mode names", async () => {
    const { calls, sink } = recorder();
    await observeKnowledgeSearch(sink, "http", { query: SECRET_QUERY }, async () =>
      page(0, { searchMode: "hybrid" }),
    );
    await observeKnowledgeSearch(sink, "http", { query: SECRET_QUERY }, async () =>
      page(7, { searchMode: "vector" }),
    );
    expect(calls.filter((call) => call.name.endsWith("_total")).map((call) => call.labels)).toEqual(
      [
        { surface: "http", mode: "hybrid", fallback_reason: "none", results: "0" },
        { surface: "http", mode: "vector", fallback_reason: "none", results: "5+" },
      ],
    );
  });

  test("never records query text, ids or titles", async () => {
    const { calls, sink } = recorder();
    await observeKnowledgeSearch(sink, "mcp", { query: SECRET_QUERY }, async () =>
      page(2, { searchMode: "hybrid" }),
    );
    observeKnowledgeRead(sink, "mcp", true);
    const recorded = JSON.stringify(calls);
    for (const forbidden of [SECRET_QUERY, "acme", ENTRY_ID, "Acme master agreement"])
      expect(recorded).not.toContain(forbidden);
    const labelNames = new Set(calls.flatMap((call) => Object.keys(call.labels ?? {})));
    expect([...labelNames].sort()).toEqual([
      "fallback_reason",
      "mode",
      "outcome",
      "results",
      "surface",
    ]);
  });

  test("a listing without query text is not a search", async () => {
    const { calls, sink } = recorder();
    const result = page(20, { searchMode: "keyword" });
    expect(await observeKnowledgeSearch(sink, "http", {}, async () => result)).toBe(result);
    expect(await observeKnowledgeSearch(sink, "http", { query: "" }, async () => result)).toBe(
      result,
    );
    expect(calls).toEqual([]);
  });

  test("a failed search rethrows the same error and counts a bounded reason", async () => {
    const { calls, sink } = recorder();
    const refusal = new KnowledgeVectorQueryRejectedError("pagination_unavailable", SECRET_QUERY);
    const outage = new Error(`connection lost while searching ${SECRET_QUERY}`);
    for (const error of [refusal, outage]) {
      await expect(
        observeKnowledgeSearch(sink, "http", { query: SECRET_QUERY }, async () => {
          throw error;
        }),
      ).rejects.toBe(error);
    }
    expect(calls).toEqual([
      expect.objectContaining({
        name: "opengeni_knowledge_search_failures_total",
        labels: { surface: "http", reason: "refused" },
      }),
      expect.objectContaining({
        name: "opengeni_knowledge_search_failures_total",
        labels: { surface: "http", reason: "error" },
      }),
    ]);
    expect(JSON.stringify(calls)).not.toContain(SECRET_QUERY);
  });

  // Each refusal in the shape `searchKnowledgeEntries` throws it in explicit
  // vector mode (hybrid answers the same rules with keyword results instead).
  const workspaceAllowance: AllowanceExhausted = {
    code: "allowance_exhausted",
    scope: "workspace",
    resetsAt: "2027-01-01T00:00:00.000Z",
    message: "The workspace usage allowance is exhausted.",
  };
  const memberAllowance: AllowanceExhausted = {
    code: "allowance_exhausted",
    scope: "member",
    subjectId: "user:someone",
    resetsAt: null,
    message: "The member usage allowance is exhausted.",
  };
  const refusals: Array<[string, () => Error]> = [
    ["no spendable credits", () => new KnowledgeVectorFundingError()],
    ["credits turned off in the workspace", () => new KnowledgeVectorCreditsDisabledError()],
    [
      "paid pagination",
      () => new KnowledgeVectorQueryRejectedError("pagination_unavailable", SECRET_QUERY),
    ],
    [
      "the per-request size limit",
      () => new KnowledgeVectorQueryRejectedError("query_limit", SECRET_QUERY),
    ],
    ["the paid rate limit", () => new KnowledgeVectorQueryRejectedError("quota", SECRET_QUERY)],
    [
      "an exhausted workspace usage allowance",
      // Core throws the allowance refusal as a plain Error carrying its fields.
      () => Object.assign(new Error(workspaceAllowance.message), workspaceAllowance),
    ],
    [
      "an exhausted member usage allowance",
      () => Object.assign(new Error(memberAllowance.message), memberAllowance),
    ],
    [
      "an EU-only workspace without an EU embedding route",
      () => sideFeatureRegionRestrictedError("knowledge_embeddings"),
    ],
  ];
  for (const [name, refusal] of refusals) {
    test(`a search refused for ${name} counts as refused`, async () => {
      const { calls, sink } = recorder();
      const error = refusal();
      await expect(
        observeKnowledgeSearch(sink, "mcp", { query: SECRET_QUERY, mode: "vector" }, async () => {
          throw error;
        }),
      ).rejects.toBe(error);
      expect(calls.map(({ name: metric, labels }) => ({ metric, labels }))).toEqual([
        {
          metric: "opengeni_knowledge_search_failures_total",
          labels: { surface: "mcp", reason: "refused" },
        },
      ]);
      expect(JSON.stringify(calls)).not.toContain(SECRET_QUERY);
    });
  }

  test("a provider failure or an unrelated coded error stays an error", async () => {
    const { calls, sink } = recorder();
    for (const error of [
      new Error("Knowledge query embedding is unavailable"),
      Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" }),
    ]) {
      await expect(
        observeKnowledgeSearch(sink, "http", { query: SECRET_QUERY }, async () => {
          throw error;
        }),
      ).rejects.toBe(error);
    }
    expect(calls.map(({ labels }) => labels?.reason)).toEqual(["error", "error"]);
  });

  test("a cursor the search rejects counts as invalid_request", async () => {
    const { calls, sink } = recorder();
    // What listKnowledgeEntries throws for a cursor that is malformed or belongs
    // to a different search: the only request validation inside a started search.
    const stale = new z.ZodError([
      { code: "custom", path: ["cursor"], message: "This search changed.", input: undefined },
    ]);
    await expect(
      observeKnowledgeSearch(sink, "mcp", { query: SECRET_QUERY }, async () => {
        throw stale;
      }),
    ).rejects.toBe(stale);
    expect(calls.map(({ name, labels }) => ({ name, labels }))).toEqual([
      {
        name: "opengeni_knowledge_search_failures_total",
        labels: { surface: "mcp", reason: "invalid_request" },
      },
    ]);
  });

  test("counts reads by surface and whether the entry was found", () => {
    const { calls, sink } = recorder();
    observeKnowledgeRead(sink, "mcp", true);
    observeKnowledgeRead(sink, "http", false);
    expect(calls.map(({ name, labels }) => ({ name, labels }))).toEqual([
      { name: "opengeni_knowledge_reads_total", labels: { surface: "mcp", outcome: "found" } },
      {
        name: "opengeni_knowledge_reads_total",
        labels: { surface: "http", outcome: "not_found" },
      },
    ]);
  });

  test("a registry failure changes neither the result nor the error", async () => {
    const broken = {
      incrementCounter: () => {
        throw new Error("registry unavailable");
      },
      observeHistogram: () => {
        throw new Error("registry unavailable");
      },
    } as unknown as KnowledgeMetricsSink;
    const result = page(1, { searchMode: "hybrid" });
    expect(
      await observeKnowledgeSearch(broken, "mcp", { query: SECRET_QUERY }, async () => result),
    ).toBe(result);
    const failure = new Error("search failed");
    await expect(
      observeKnowledgeSearch(broken, "mcp", { query: SECRET_QUERY }, async () => {
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(() => observeKnowledgeRead(broken, "mcp", true)).not.toThrow();
  });

  test("without a registry the search runs untouched", async () => {
    const result = page(1, { searchMode: "hybrid" });
    expect(
      await observeKnowledgeSearch(undefined, "mcp", { query: SECRET_QUERY }, async () => result),
    ).toBe(result);
    expect(() => observeKnowledgeRead(undefined, "http", false)).not.toThrow();
  });
});
