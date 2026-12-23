import * as schema from "@opengeni/db/schema";
import type { DocumentSearchResult } from "@opengeni/contracts";
import { errorMessage } from "@opengeni/contracts/values";
import type { Database } from "@opengeni/db";
import { type SQL, and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import {
  assertDocumentAccountWorkspace,
  documentAccessConditions,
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
import type { DocumentSearchInput } from "./types";
import { cleanStringArray } from "./values";

export async function searchDocuments(
  db: Database,
  input: DocumentSearchInput,
  services: Pick<DocumentServices, "embedder"> = createDocumentServices(),
): Promise<DocumentSearchResult[]> {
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
  return mergeDocumentSearchRows(rows, mode).slice(0, limit);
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
