import * as schema from "@opengeni/db/schema";
import {
  type DocumentSearchMode,
  KNOWLEDGE_SEARCH_MAX_FLOOR_OMISSIONS,
  KNOWLEDGE_SEARCH_MAX_RESPONSE_BYTES,
  KNOWLEDGE_SEARCH_MAX_RESULTS,
  KNOWLEDGE_SEARCH_MIN_KEYWORD_SCORE,
  KNOWLEDGE_SEARCH_MIN_VECTOR_SCORE,
  KNOWLEDGE_SEARCH_TOKEN_ESTIMATE_BYTES_PER_TOKEN,
  type KnowledgeRecord,
  type KnowledgeSearchResponse,
  type KnowledgeSearchResult,
} from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import { and, eq, inArray } from "drizzle-orm";
import { createHash } from "node:crypto";
import {
  canonicalEffectiveDocumentSubject,
  documentAccessConditions,
  resolveEffectiveDocumentAccess,
  withDocumentAccountRls,
} from "./access";
import {
  knowledgeChunkRecord,
  knowledgeNextChunkIdProjection,
  knowledgePreviousChunkIdProjection,
} from "./knowledge-records";
import { searchDocumentCandidates } from "./search";
import { googleDriveCitationProjection, roundScore } from "./search-rows";
import { type DocumentServices, createDocumentServices } from "./services";
import type { EffectiveDocumentSearchInput } from "./types";

/**
 * Agent-facing Knowledge search over the existing Documents evidence store.
 * Search selects candidates only after authority filtering; this second read
 * rechecks every exact chunk before projecting it, so a record revoked between
 * ranking and response construction disappears rather than leaking stale data.
 */
export async function searchEffectiveKnowledge(
  db: Database,
  input: EffectiveDocumentSearchInput,
  services: Pick<DocumentServices, "embedder"> = createDocumentServices(),
): Promise<KnowledgeSearchResponse> {
  const initiatingSubjectId = canonicalEffectiveDocumentSubject(input.initiatingSubjectId);
  const requestedLimit = Math.min(Math.max(input.limit ?? 5, 1), KNOWLEDGE_SEARCH_MAX_RESULTS);
  const access = await resolveEffectiveDocumentAccess(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    initiatingSubjectId,
    surface: input.surface,
    agentAuthority: input.agentAuthority,
  });
  // Pull a bounded surplus so the permission-safe result set can still satisfy
  // the caller after relevance filtering and exact-content deduplication.
  const candidateLimit = Math.min(requestedLimit * 4, KNOWLEDGE_SEARCH_MAX_RESULTS);
  const rankedSelection = await searchDocumentCandidates(
    db,
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      query: input.query,
      limit: candidateLimit,
      ...(input.baseIds ? { baseIds: input.baseIds } : {}),
      ...(input.mode ? { mode: input.mode } : {}),
      ...(input.sourceKinds ? { sourceKinds: input.sourceKinds } : {}),
      ...(input.authorityKinds ? { authorityKinds: input.authorityKinds } : {}),
      ...(input.aclTags ? { aclTags: input.aclTags } : {}),
      access,
    },
    services,
    {
      vectorScore: KNOWLEDGE_SEARCH_MIN_VECTOR_SCORE,
      keywordScore: KNOWLEDGE_SEARCH_MIN_KEYWORD_SCORE,
    },
  );
  const ranked = rankedSelection.results;
  if (ranked.length === 0) {
    return selectKnowledgeSearchResults({
      candidates: [],
      rankedCandidateCount: 0,
      requestedLimit,
      alreadyBelowRelevanceFloor: rankedSelection.belowRelevanceFloor,
    });
  }
  const current = await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    access,
    async (scopedDb) =>
      await scopedDb
        .select({
          chunk: schema.documentChunks,
          document: schema.documents,
          citation: googleDriveCitationProjection(input.workspaceId, access),
          previousChunkId: knowledgePreviousChunkIdProjection(),
          nextChunkId: knowledgeNextChunkIdProjection(),
        })
        .from(schema.documentChunks)
        .innerJoin(schema.documents, eq(schema.documentChunks.documentId, schema.documents.id))
        .where(
          and(
            eq(schema.documents.accountId, input.accountId),
            eq(schema.documentChunks.accountId, input.accountId),
            inArray(
              schema.documentChunks.id,
              ranked.map((result) => result.chunkId),
            ),
            eq(schema.documents.status, "ready"),
            ...(input.authorityKinds?.length
              ? [inArray(schema.documents.authorityKind, input.authorityKinds)]
              : []),
            ...documentAccessConditions(input.workspaceId, access),
          ),
        ),
  );
  const currentByChunkId = new Map(current.map((row) => [row.chunk.id, row]));
  return selectKnowledgeSearchResults({
    rankedCandidateCount: ranked.length,
    requestedLimit,
    alreadyBelowRelevanceFloor: rankedSelection.belowRelevanceFloor,
    candidates: ranked.flatMap((rankedResult) => {
      const row = currentByChunkId.get(rankedResult.chunkId);
      if (!row) return [];
      return [
        {
          record: knowledgeChunkRecord(row.document, row.chunk, row.citation, {
            previousChunkId: row.previousChunkId,
            nextChunkId: row.nextChunkId,
          }),
          semanticScore: rankedResult.score,
          matchType: rankedResult.matchType,
          vectorScore: rankedResult.vectorScore,
          keywordScore: rankedResult.keywordScore,
        },
      ];
    }),
  });
}

type KnowledgeSearchCandidate = {
  record: KnowledgeRecord;
  semanticScore: number;
  matchType: DocumentSearchMode;
  vectorScore: number | null;
  keywordScore: number | null;
};

type KnowledgeSearchSelectionInput = {
  candidates: KnowledgeSearchCandidate[];
  rankedCandidateCount: number;
  requestedLimit: number;
  alreadyBelowRelevanceFloor?: number | undefined;
  now?: Date | undefined;
};

/**
 * Deterministic, content-safe final selection over already-authorized and
 * freshly rechecked Knowledge candidates. Exported for boundary tests; callers
 * must never use it as a substitute for the database authorization pass above.
 */
export function selectKnowledgeSearchResults(
  input: KnowledgeSearchSelectionInput,
): KnowledgeSearchResponse {
  const requestedLimit = Math.min(
    Math.max(Math.trunc(input.requestedLimit), 1),
    KNOWLEDGE_SEARCH_MAX_RESULTS,
  );
  const nowMs = (input.now ?? new Date()).getTime();
  let belowRelevanceFloor = Math.min(
    Math.max(0, Math.trunc(input.alreadyBelowRelevanceFloor ?? 0)),
    KNOWLEDGE_SEARCH_MAX_FLOOR_OMISSIONS,
  );
  const relevant: KnowledgeSearchResult[] = [];
  for (const candidate of input.candidates) {
    const relevanceSignals: Array<"vector" | "keyword"> = [];
    if (
      candidate.vectorScore !== null &&
      candidate.vectorScore >= KNOWLEDGE_SEARCH_MIN_VECTOR_SCORE
    ) {
      relevanceSignals.push("vector");
    }
    if (
      candidate.keywordScore !== null &&
      candidate.keywordScore >= KNOWLEDGE_SEARCH_MIN_KEYWORD_SCORE
    ) {
      relevanceSignals.push("keyword");
    }
    if (relevanceSignals.length === 0) {
      belowRelevanceFloor = Math.min(belowRelevanceFloor + 1, KNOWLEDGE_SEARCH_MAX_FLOOR_OMISSIONS);
      continue;
    }
    const freshness = knowledgeFreshness(candidate.record.quality.freshnessAt, nowMs);
    const qualityAdjustment = freshness === "current" ? 0.02 : freshness === "aging" ? 0.01 : 0;
    relevant.push({
      record: candidate.record,
      retrieval: {
        score: roundScore(Math.min(1, candidate.semanticScore + qualityAdjustment)),
        semanticScore: roundScore(candidate.semanticScore),
        matchType: candidate.matchType,
        vectorScore: candidate.vectorScore === null ? null : roundScore(candidate.vectorScore),
        keywordScore: candidate.keywordScore === null ? null : roundScore(candidate.keywordScore),
        relevanceSignals,
        freshness,
        qualityAdjustment,
        duplicateCount: 0,
      },
    });
  }
  relevant.sort(compareKnowledgeSearchResults);

  const deduped: KnowledgeSearchResult[] = [];
  const byContent = new Map<string, number>();
  let asDuplicate = 0;
  for (const result of relevant) {
    const key = knowledgeTextualContentKey(result.record);
    const retainedIndex = byContent.get(key);
    if (retainedIndex === undefined) {
      byContent.set(key, deduped.length);
      deduped.push(result);
      continue;
    }
    asDuplicate += 1;
    const retained = deduped[retainedIndex]!;
    retained.retrieval.duplicateCount += 1;
  }

  const forLimit = Math.max(0, deduped.length - requestedLimit);
  const bounded = deduped.slice(0, requestedLimit);
  let forResponseBudget = 0;
  let response = knowledgeSearchResponse({
    results: bounded,
    rankedCandidateCount: input.rankedCandidateCount,
    recheckedCandidateCount: input.candidates.length,
    belowRelevanceFloor,
    asDuplicate,
    forLimit,
    forResponseBudget,
  });
  while (knowledgeResponseBytes(response) > KNOWLEDGE_SEARCH_MAX_RESPONSE_BYTES) {
    if (bounded.length === 0) {
      throw new Error("knowledge search selection facts exceed the response budget");
    }
    bounded.pop();
    forResponseBudget += 1;
    response = knowledgeSearchResponse({
      results: bounded,
      rankedCandidateCount: input.rankedCandidateCount,
      recheckedCandidateCount: input.candidates.length,
      belowRelevanceFloor,
      asDuplicate,
      forLimit,
      forResponseBudget,
    });
  }
  return response;
}

function compareKnowledgeSearchResults(
  left: KnowledgeSearchResult,
  right: KnowledgeSearchResult,
): number {
  return (
    right.retrieval.score - left.retrieval.score ||
    right.retrieval.semanticScore - left.retrieval.semanticScore ||
    (right.retrieval.vectorScore ?? 0) - (left.retrieval.vectorScore ?? 0) ||
    (right.retrieval.keywordScore ?? 0) - (left.retrieval.keywordScore ?? 0) ||
    (left.record.id === right.record.id ? 0 : left.record.id < right.record.id ? -1 : 1)
  );
}

function knowledgeFreshness(value: string, nowMs: number): "current" | "aging" | "stale" {
  const freshnessMs = Date.parse(value);
  if (!Number.isFinite(freshnessMs)) return "stale";
  const ageDays = Math.max(0, (nowMs - freshnessMs) / 86_400_000);
  if (ageDays <= 90) return "current";
  return ageDays <= 365 ? "aging" : "stale";
}

function knowledgeTextualContentKey(record: KnowledgeRecord): string {
  return createHash("sha256")
    .update("opengeni:knowledge-search-content:v1\0")
    .update(record.title)
    .update("\0")
    .update(
      JSON.stringify({
        body: record.content.body,
        summary: record.content.summary,
        topics: record.content.topics,
      }),
    )
    .digest("hex");
}

function knowledgeSearchResponse(input: {
  results: KnowledgeSearchResult[];
  rankedCandidateCount: number;
  recheckedCandidateCount: number;
  belowRelevanceFloor: number;
  asDuplicate: number;
  forLimit: number;
  forResponseBudget: number;
}): KnowledgeSearchResponse {
  const selection = {
    relevanceFloor: {
      policy: "any_signal" as const,
      vectorScore: KNOWLEDGE_SEARCH_MIN_VECTOR_SCORE as 0.52,
      keywordScore: KNOWLEDGE_SEARCH_MIN_KEYWORD_SCORE as 0.01,
    },
    dedupe: { policy: "exact_textual_content" as const },
    candidates: {
      ranked: input.rankedCandidateCount,
      rechecked: input.recheckedCandidateCount,
      omittedOnRecheck: Math.max(0, input.rankedCandidateCount - input.recheckedCandidateCount),
    },
    omitted: {
      belowRelevanceFloor: input.belowRelevanceFloor,
      asDuplicate: input.asDuplicate,
      forLimit: input.forLimit,
      forResponseBudget: input.forResponseBudget,
    },
    budget: {
      maxResults: KNOWLEDGE_SEARCH_MAX_RESULTS as 50,
      maxResponseBytes: KNOWLEDGE_SEARCH_MAX_RESPONSE_BYTES as 65_536,
      responseBytes: 0,
      tokenEstimateBytesPerToken: KNOWLEDGE_SEARCH_TOKEN_ESTIMATE_BYTES_PER_TOKEN as 4,
      estimatedTokens: 0,
      maxEstimatedTokens: Math.ceil(
        KNOWLEDGE_SEARCH_MAX_RESPONSE_BYTES / KNOWLEDGE_SEARCH_TOKEN_ESTIMATE_BYTES_PER_TOKEN,
      ) as 16_384,
    },
  };
  const response: KnowledgeSearchResponse = {
    results: [...input.results],
    selection,
  };
  // The counters themselves contribute a few bytes. Iterate to a fixed point so
  // responseBytes describes the actual serialized response, not an approximation.
  for (let index = 0; index < 8; index += 1) {
    const responseBytes = knowledgeResponseBytes(response);
    const estimatedTokens = Math.ceil(
      responseBytes / KNOWLEDGE_SEARCH_TOKEN_ESTIMATE_BYTES_PER_TOKEN,
    );
    if (
      response.selection.budget.responseBytes === responseBytes &&
      response.selection.budget.estimatedTokens === estimatedTokens
    ) {
      break;
    }
    response.selection.budget.responseBytes = responseBytes;
    response.selection.budget.estimatedTokens = estimatedTokens;
  }
  return response;
}

function knowledgeResponseBytes(response: KnowledgeSearchResponse): number {
  return Buffer.byteLength(JSON.stringify(response), "utf8");
}
