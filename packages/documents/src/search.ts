import * as schema from "@opengeni/db/schema";
import type { DocumentSearchResult } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import type { Database } from "@opengeni/db";
import { type SQL, and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  assertDocumentAccountWorkspace,
  documentAccessConditions,
  resolveEffectiveDocumentAccess,
  withDocumentAccountRls,
} from "./access";
import { validateEmbedding } from "./embedding";
import {
  type CombinedSearchRow,
  googleDriveCitationProjection,
  mapSearchRowBase,
  mergeDocumentSearchRows,
  normalizeKeywordScore,
} from "./search-rows";
import { type DocumentServices, createDocumentServices } from "./services";
import type {
  DocumentAccessFilter,
  DocumentSearchInput,
  EffectiveDocumentSearchInput,
} from "./types";
import { cleanString, cleanStringArray } from "./values";

export async function searchDocuments(
  db: Database,
  input: DocumentSearchInput,
  services: Pick<DocumentServices, "embedder"> = createDocumentServices(),
): Promise<DocumentSearchResult[]> {
  return (await searchDocumentCandidates(db, input, services)).results;
}

export type DocumentCandidateRelevanceFloor = {
  vectorScore: number;
  keywordScore: number;
};

export async function searchDocumentCandidates(
  db: Database,
  input: DocumentSearchInput,
  services: Pick<DocumentServices, "embedder">,
  relevanceFloor?: DocumentCandidateRelevanceFloor,
): Promise<{ results: DocumentSearchResult[]; belowRelevanceFloor: number }> {
  await assertDocumentAccountWorkspace(db, input.accountId, input.workspaceId);
  const mode = input.mode ?? "hybrid";
  const limit = Math.min(Math.max(input.limit ?? 5, 1), 50);
  const candidateLimit = mode === "hybrid" ? Math.min(limit * 4, 100) : limit;
  const rows: CombinedSearchRow[] = [];
  if (mode === "vector" || mode === "hybrid") {
    try {
      rows.push(...(await vectorSearchDocuments(db, input, candidateLimit, services)));
    } catch (error) {
      if (mode === "vector") {
        throw error;
      }
      console.warn(
        "document hybrid search vector component failed; falling back to keyword search",
        {
          workspaceId: input.workspaceId,
          error: errorMessage(error),
        },
      );
    }
  }
  if (mode === "keyword" || mode === "hybrid") {
    rows.push(...(await keywordSearchDocuments(db, input, candidateLimit)));
  }
  const merged = mergeDocumentSearchRows(rows, mode);
  return selectDocumentSearchCandidateWindow(merged, limit, relevanceFloor);
}

export function selectDocumentSearchCandidateWindow(
  merged: DocumentSearchResult[],
  limit: number,
  relevanceFloor?: DocumentCandidateRelevanceFloor,
): { results: DocumentSearchResult[]; belowRelevanceFloor: number } {
  const boundedLimit = Math.min(Math.max(Math.trunc(limit), 1), 50);
  if (!relevanceFloor) {
    return { results: merged.slice(0, boundedLimit), belowRelevanceFloor: 0 };
  }
  let belowRelevanceFloor = 0;
  const relevant = merged.filter((result) => {
    const included =
      (result.vectorScore !== null && result.vectorScore >= relevanceFloor.vectorScore) ||
      (result.keywordScore !== null && result.keywordScore >= relevanceFloor.keywordScore);
    if (!included) belowRelevanceFloor += 1;
    return included;
  });
  return { results: relevant.slice(0, boundedLimit), belowRelevanceFloor };
}

/**
 * Canonical effective retrieval composition for API, SDK, and MCP surfaces.
 * Callers supply the already-authorized immutable initiating subject; no
 * request/tool input can replace it with another user's personal authority.
 */
export async function searchEffectiveDocuments(
  db: Database,
  input: EffectiveDocumentSearchInput,
  services: Pick<DocumentServices, "embedder"> = createDocumentServices(),
): Promise<DocumentSearchResult[]> {
  const initiatingSubjectId = cleanString(input.initiatingSubjectId);
  if (!initiatingSubjectId) {
    throw new Error("effective document retrieval requires an initiating subject");
  }
  const access = await resolveEffectiveDocumentAccess(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    initiatingSubjectId,
    surface: input.surface,
    agentAuthority: input.agentAuthority,
  });
  return await searchDocuments(
    db,
    {
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      query: input.query,
      baseIds: input.baseIds,
      limit: input.limit,
      mode: input.mode,
      sourceKinds: input.sourceKinds,
      authorityKinds: input.authorityKinds,
      aclTags: input.aclTags,
      // Construct the lower-level access filter here instead of spreading the
      // caller input, so an untyped/legacy access override is always ignored.
      access,
    },
    services,
  );
}

async function vectorSearchDocuments(
  db: Database,
  input: DocumentSearchInput,
  limit: number,
  services: Pick<DocumentServices, "embedder">,
): Promise<CombinedSearchRow[]> {
  const queryEmbedding = await services.embedder.embedQuery(input.query);
  validateEmbedding(queryEmbedding, services.embedder.dimensions, services.embedder.model);
  const distance = sql<number>`${schema.documentChunks.embedding} <=> ${vectorLiteral(queryEmbedding)}::vector`;
  const rows = await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    input.access,
    async (scopedDb) =>
      await scopedDb
        .select({
          chunkId: schema.documentChunks.id,
          workspaceId: schema.documentChunks.workspaceId,
          documentId: schema.documentChunks.documentId,
          baseId: schema.documentChunks.baseId,
          fileId: schema.documentChunks.fileId,
          title: schema.documents.title,
          text: schema.documentChunks.text,
          chunkIndex: schema.documentChunks.chunkIndex,
          metadata: schema.documentChunks.metadata,
          sourceKind: schema.documents.sourceKind,
          sourceUri: schema.documents.sourceUri,
          sourceExternalId: schema.documents.sourceExternalId,
          sourceTitle: schema.documents.sourceTitle,
          sourceAuthor: schema.documents.sourceAuthor,
          sourceCreatedAt: schema.documents.sourceCreatedAt,
          sourceUpdatedAt: schema.documents.sourceUpdatedAt,
          sourceVersion: schema.documents.sourceVersion,
          aclTags: schema.documents.aclTags,
          authorityKind: schema.documents.authorityKind,
          authorityWorkspaceId: schema.documents.authorityWorkspaceId,
          authoritySubjectId: schema.documents.authoritySubjectId,
          citation: googleDriveCitationProjection(input.workspaceId, input.access),
          distance,
        })
        .from(schema.documentChunks)
        .innerJoin(schema.documents, eq(schema.documentChunks.documentId, schema.documents.id))
        .where(and(...documentSearchConditions(input, services.embedder.model)))
        .orderBy(distance, asc(schema.documentChunks.id))
        .limit(limit),
  );
  return rows.map((row) => ({
    ...mapSearchRowBase(row),
    vectorScore: 1 / (1 + Number(row.distance)),
    keywordScore: null,
  }));
}

async function keywordSearchDocuments(
  db: Database,
  input: DocumentSearchInput,
  limit: number,
): Promise<CombinedSearchRow[]> {
  const rank = sql<number>`ts_rank_cd(to_tsvector('simple', ${schema.documentChunks.text}), plainto_tsquery('simple', ${input.query}))`;
  const rows = await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    input.access,
    async (scopedDb) =>
      await scopedDb
        .select({
          chunkId: schema.documentChunks.id,
          workspaceId: schema.documentChunks.workspaceId,
          documentId: schema.documentChunks.documentId,
          baseId: schema.documentChunks.baseId,
          fileId: schema.documentChunks.fileId,
          title: schema.documents.title,
          text: schema.documentChunks.text,
          chunkIndex: schema.documentChunks.chunkIndex,
          metadata: schema.documentChunks.metadata,
          sourceKind: schema.documents.sourceKind,
          sourceUri: schema.documents.sourceUri,
          sourceExternalId: schema.documents.sourceExternalId,
          sourceTitle: schema.documents.sourceTitle,
          sourceAuthor: schema.documents.sourceAuthor,
          sourceCreatedAt: schema.documents.sourceCreatedAt,
          sourceUpdatedAt: schema.documents.sourceUpdatedAt,
          sourceVersion: schema.documents.sourceVersion,
          aclTags: schema.documents.aclTags,
          authorityKind: schema.documents.authorityKind,
          authorityWorkspaceId: schema.documents.authorityWorkspaceId,
          authoritySubjectId: schema.documents.authoritySubjectId,
          citation: googleDriveCitationProjection(input.workspaceId, input.access),
          rank,
        })
        .from(schema.documentChunks)
        .innerJoin(schema.documents, eq(schema.documentChunks.documentId, schema.documents.id))
        .where(
          and(
            ...documentSearchConditions(input),
            sql`to_tsvector('simple', ${schema.documentChunks.text}) @@ plainto_tsquery('simple', ${input.query})`,
          ),
        )
        .orderBy(desc(rank), asc(schema.documentChunks.id))
        .limit(limit),
  );
  return rows.map((row) => ({
    ...mapSearchRowBase(row),
    vectorScore: null,
    keywordScore: normalizeKeywordScore(Number(row.rank)),
  }));
}

export async function getDocumentChunk(
  db: Database,
  accountId: string,
  workspaceId: string,
  chunkId: string,
  access?: DocumentAccessFilter,
): Promise<DocumentSearchResult | null> {
  const [row] = await withDocumentAccountRls(
    db,
    accountId,
    workspaceId,
    access,
    async (scopedDb) =>
      await scopedDb
        .select({
          chunkId: schema.documentChunks.id,
          workspaceId: schema.documentChunks.workspaceId,
          documentId: schema.documentChunks.documentId,
          baseId: schema.documentChunks.baseId,
          fileId: schema.documentChunks.fileId,
          title: schema.documents.title,
          text: schema.documentChunks.text,
          chunkIndex: schema.documentChunks.chunkIndex,
          metadata: schema.documentChunks.metadata,
          sourceKind: schema.documents.sourceKind,
          sourceUri: schema.documents.sourceUri,
          sourceExternalId: schema.documents.sourceExternalId,
          sourceTitle: schema.documents.sourceTitle,
          sourceAuthor: schema.documents.sourceAuthor,
          sourceCreatedAt: schema.documents.sourceCreatedAt,
          sourceUpdatedAt: schema.documents.sourceUpdatedAt,
          sourceVersion: schema.documents.sourceVersion,
          aclTags: schema.documents.aclTags,
          authorityKind: schema.documents.authorityKind,
          authorityWorkspaceId: schema.documents.authorityWorkspaceId,
          authoritySubjectId: schema.documents.authoritySubjectId,
          citation: googleDriveCitationProjection(workspaceId, access),
        })
        .from(schema.documentChunks)
        .innerJoin(schema.documents, eq(schema.documentChunks.documentId, schema.documents.id))
        .where(
          and(
            eq(schema.documents.accountId, accountId),
            eq(schema.documentChunks.accountId, accountId),
            eq(schema.documentChunks.id, chunkId),
            eq(schema.documents.status, "ready"),
            ...documentAccessConditions(workspaceId, access),
          ),
        )
        .limit(1),
  );
  if (!row) return null;
  return {
    ...mapSearchRowBase(row),
    score: 1,
    matchType: "hybrid",
    vectorScore: null,
    keywordScore: null,
  };
}

function documentSearchConditions(input: DocumentSearchInput, embeddingModel?: string): SQL[] {
  const conditions: SQL[] = [
    eq(schema.documents.status, "ready"),
    eq(schema.documents.accountId, input.accountId),
    eq(schema.documentChunks.accountId, input.accountId),
    ...documentAccessConditions(input.workspaceId, input.access),
  ];
  if (embeddingModel) {
    conditions.push(eq(schema.documentChunks.embeddingModel, embeddingModel));
  }
  if (input.baseIds?.length) {
    conditions.push(inArray(schema.documentChunks.baseId, input.baseIds));
  }
  if (input.sourceKinds?.length) {
    conditions.push(inArray(schema.documents.sourceKind, input.sourceKinds));
  }
  if (input.authorityKinds?.length) {
    conditions.push(inArray(schema.documents.authorityKind, input.authorityKinds));
  }
  const aclTags = cleanStringArray(input.aclTags);
  if (aclTags.length > 0) {
    conditions.push(sql`${schema.documents.aclTags} @> ${JSON.stringify(aclTags)}::jsonb`);
  }
  return conditions;
}

function vectorLiteral(values: number[]): string {
  return `[${values.join(",")}]`;
}
