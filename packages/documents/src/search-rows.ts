import * as schema from "@opengeni/db/schema";
import {
  type DocumentSearchMode,
  type DocumentSearchResult,
  KnowledgeProviderCitation,
  type KnowledgeProviderCitation as KnowledgeProviderCitationValue,
} from "@opengeni/contracts";
import { type SQL, sql } from "drizzle-orm";
import { normalizeDocumentAuthorityKind, normalizeKnowledgeSourceKind } from "./rows";
import type { DocumentAccessFilter } from "./types";
import { cleanString, cleanStringArray } from "./values";

type SearchRowBase = Omit<
  DocumentSearchResult,
  "score" | "matchType" | "vectorScore" | "keywordScore"
>;

export type CombinedSearchRow = SearchRowBase & {
  vectorScore: number | null;
  keywordScore: number | null;
};

export function mapSearchRowBase(row: {
  chunkId: string;
  workspaceId: string;
  documentId: string;
  baseId: string;
  fileId: string;
  title: string;
  text: string;
  chunkIndex: number;
  metadata: Record<string, unknown>;
  sourceKind: string;
  sourceUri: string | null;
  sourceExternalId: string | null;
  sourceTitle: string | null;
  sourceAuthor: string | null;
  sourceCreatedAt: Date | null;
  sourceUpdatedAt: Date | null;
  sourceVersion: string | null;
  aclTags: string[];
  authorityKind: string;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
  citation?: unknown;
}): SearchRowBase {
  return {
    chunkId: row.chunkId,
    workspaceId: row.workspaceId,
    documentId: row.documentId,
    baseId: row.baseId,
    fileId: row.fileId,
    title: row.title,
    text: row.text,
    chunkIndex: row.chunkIndex,
    metadata: row.metadata,
    sourceKind: normalizeKnowledgeSourceKind(row.sourceKind),
    sourceUri: row.sourceUri,
    sourceExternalId: row.sourceExternalId,
    sourceTitle: row.sourceTitle,
    sourceAuthor: row.sourceAuthor,
    sourceCreatedAt: row.sourceCreatedAt?.toISOString() ?? null,
    sourceUpdatedAt: row.sourceUpdatedAt?.toISOString() ?? null,
    sourceVersion: row.sourceVersion,
    aclTags: cleanStringArray(row.aclTags),
    authorityKind: normalizeDocumentAuthorityKind(row.authorityKind),
    authorityWorkspaceId: row.authorityWorkspaceId,
    authoritySubjectId: row.authoritySubjectId,
    citation: parseKnowledgeProviderCitation(row.citation),
  };
}

export function googleDriveCitationProjection(
  workspaceId: string,
  access: DocumentAccessFilter | undefined,
): SQL<unknown> {
  const viewer = cleanString(access?.viewerSubjectId ?? null);
  const viewerSql = viewer ? sql`${viewer}` : sql`NULL::text`;
  return sql`google_drive_document_citation(
    ${schema.documents.accountId},
    ${workspaceId}::uuid,
    ${viewerSql},
    ${schema.documents.id},
    ${schema.documents.fileId}
  )`;
}

export function parseKnowledgeProviderCitation(
  value: unknown,
): KnowledgeProviderCitationValue | null {
  return value === null || value === undefined ? null : KnowledgeProviderCitation.parse(value);
}

export function mergeDocumentSearchRows(
  rows: CombinedSearchRow[],
  mode: DocumentSearchMode,
): DocumentSearchResult[] {
  const byChunk = new Map<string, CombinedSearchRow>();
  for (const row of rows) {
    const existing = byChunk.get(row.chunkId);
    if (!existing) {
      byChunk.set(row.chunkId, row);
      continue;
    }
    byChunk.set(row.chunkId, {
      ...existing,
      vectorScore: Math.max(existing.vectorScore ?? 0, row.vectorScore ?? 0) || null,
      keywordScore: Math.max(existing.keywordScore ?? 0, row.keywordScore ?? 0) || null,
    });
  }
  return [...byChunk.values()]
    .map((row) => {
      const vectorScore = row.vectorScore;
      const keywordScore = row.keywordScore;
      const matchType: DocumentSearchMode =
        vectorScore !== null && keywordScore !== null
          ? "hybrid"
          : vectorScore !== null
            ? "vector"
            : "keyword";
      return {
        ...row,
        score: combinedSearchScore(mode, vectorScore, keywordScore, matchType),
        matchType,
      };
    })
    .sort(
      (left, right) =>
        right.score - left.score ||
        (right.vectorScore ?? 0) - (left.vectorScore ?? 0) ||
        (right.keywordScore ?? 0) - (left.keywordScore ?? 0) ||
        left.chunkIndex - right.chunkIndex ||
        (left.chunkId === right.chunkId ? 0 : left.chunkId < right.chunkId ? -1 : 1),
    );
}

function combinedSearchScore(
  mode: DocumentSearchMode,
  vectorScore: number | null,
  keywordScore: number | null,
  matchType: DocumentSearchMode,
): number {
  const vector = vectorScore ?? 0;
  const keyword = keywordScore ?? 0;
  if (mode === "vector") return roundScore(vector);
  if (mode === "keyword") return roundScore(keyword);
  return roundScore(
    Math.min(1, 0.65 * vector + 0.35 * keyword + (matchType === "hybrid" ? 0.1 : 0)),
  );
}

export function normalizeKeywordScore(rank: number): number {
  if (!Number.isFinite(rank) || rank <= 0) {
    return 0;
  }
  return rank / (rank + 1);
}

export function roundScore(value: number): number {
  return Number(value.toFixed(6));
}
