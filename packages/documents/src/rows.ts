import type * as schema from "@opengeni/db/schema";
import type {
  Document,
  DocumentAuthorityKind,
  DocumentBase,
  DocumentCuration,
  DocumentCurationStatus,
  DocumentVisibility,
  IndexedDocumentSummary,
  KnowledgeSourceKind,
} from "@opengeni/contracts";
import { cleanStringArray } from "./values";

export type DocumentRow = typeof schema.documents.$inferSelect;

export function normalizeKnowledgeSourceKind(value: string): KnowledgeSourceKind {
  switch (value) {
    case "manual_upload":
    case "meeting_transcript":
    case "repository":
    case "email":
    case "chat":
    case "document":
    case "web":
    case "other":
      return value;
    default:
      return "other";
  }
}

export function mapDocumentBase(row: typeof schema.documentBases.$inferSelect): DocumentBase {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    description: row.description,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapDocument(row: typeof schema.documents.$inferSelect): Document {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    baseId: row.baseId,
    fileId: row.fileId,
    status: row.status as Document["status"],
    title: row.title,
    parser: row.parser,
    chunkCount: row.chunkCount,
    error: row.error,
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
    authorityId: row.authorityId,
    visibility: normalizeDocumentVisibility(row.visibility),
    createdBy: row.createdBy,
    agentAccess: row.agentAccess,
    summary: row.summary,
    topics: cleanStringArray(row.topics),
    curationStatus: normalizeDocumentCurationStatus(row.curationStatus),
    curation: (row.curation as DocumentCuration | null) ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function mapIndexedDocumentSummary(
  row: typeof schema.documents.$inferSelect,
): IndexedDocumentSummary {
  if (row.indexSequence === null || row.indexedAt === null) {
    throw new Error(`Ready document is missing index completion metadata: ${row.id}`);
  }
  return {
    id: row.id,
    title: row.title,
    parser: row.parser,
    chunkCount: row.chunkCount,
    indexedAt: row.indexedAt.toISOString(),
    summary: row.summary,
    topics: cleanStringArray(row.topics),
    source: {
      kind: normalizeKnowledgeSourceKind(row.sourceKind),
      uri: row.sourceUri,
      externalId: row.sourceExternalId,
      title: row.sourceTitle,
      author: row.sourceAuthor,
      createdAt: row.sourceCreatedAt?.toISOString() ?? null,
      updatedAt: row.sourceUpdatedAt?.toISOString() ?? null,
      version: row.sourceVersion,
    },
    provenance: {
      ingestionWorkspaceId: row.workspaceId,
      baseId: row.baseId,
      fileId: row.fileId,
      authorityKind: normalizeDocumentAuthorityKind(row.authorityKind),
      authorityWorkspaceId: row.authorityWorkspaceId,
      authoritySubjectId: row.authoritySubjectId,
      createdBy: row.createdBy,
      createdAt: row.createdAt.toISOString(),
    },
  };
}

export function normalizeDocumentAuthorityKind(value: string): DocumentAuthorityKind {
  switch (value) {
    case "organization":
    case "personal":
      return value;
    default:
      return "workspace";
  }
}

function normalizeDocumentVisibility(value: string): DocumentVisibility {
  return value === "private" ? "private" : "workspace";
}

function normalizeDocumentCurationStatus(value: string): DocumentCurationStatus {
  switch (value) {
    case "pending":
    case "suggested":
    case "auto_filed":
    case "failed":
      return value;
    default:
      return "none";
  }
}
