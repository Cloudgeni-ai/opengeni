import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { KnowledgeProviderCitation } from "../knowledge";

export const DocumentStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["queued", "indexing", "ready", "failed"]),
);

export type DocumentStatus = z.infer<typeof DocumentStatus>;

export const KnowledgeSourceKind = /* @__PURE__ */ defineSchema(() =>
  z.enum([
    "manual_upload",
    "meeting_transcript",
    "repository",
    "email",
    "chat",
    "document",
    "web",
    "other",
  ]),
);

export type KnowledgeSourceKind = z.infer<typeof KnowledgeSourceKind>;

export const DocumentSearchMode = /* @__PURE__ */ defineSchema(() =>
  z.enum(["hybrid", "vector", "keyword"]),
);

export type DocumentSearchMode = z.infer<typeof DocumentSearchMode>;

// Durable document authority. Collections/bases are organizational metadata,
// never an authorization boundary.
export const DocumentAuthorityKind = /* @__PURE__ */ defineSchema(() =>
  z.enum(["organization", "workspace", "personal"]),
);

export type DocumentAuthorityKind = z.infer<typeof DocumentAuthorityKind>;

// 'workspace' documents are readable by anyone with workspace access;
// 'private' documents are readable only by the grant subject that created them.
// Retained as a compatibility projection over authorityKind:
// personal -> private; organization/workspace -> workspace.
export const DocumentVisibility = /* @__PURE__ */ defineSchema(() =>
  z.enum(["workspace", "private"]),
);

export type DocumentVisibility = z.infer<typeof DocumentVisibility>;

// Knowledge-drop auto-curation lifecycle. 'none' = ordinary caller-described add
// (never auto-curated). 'pending' = dropped, curation runs during indexing.
// 'suggested' = curated but the base move was NOT applied (low confidence or
// conflict) — the suggestion lives in Document.curation. 'auto_filed' = curated
// and moved into the suggested base. 'failed' = curation errored (fail-soft;
// the document still indexes and stays searchable).
export const DocumentCurationStatus = /* @__PURE__ */ defineSchema(() =>
  z.enum(["none", "pending", "suggested", "auto_filed", "failed"]),
);

export type DocumentCurationStatus = z.infer<typeof DocumentCurationStatus>;

// Curator audit blob persisted on the document.
export const DocumentCuration = /* @__PURE__ */ defineSchema(() =>
  z.object({
    suggestedBaseId: primitives.nullableUuid,
    suggestedBaseName: primitives.nullableString,
    confidence: z.number().min(0).max(1),
    reason: primitives.nullableString,
    originalTitle: primitives.nullableString,
    model: primitives.nullableString,
  }),
);

export type DocumentCuration = z.infer<typeof DocumentCuration>;

export const DocumentBase = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    name: primitives.string,
    description: primitives.nullableString,
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type DocumentBase = z.infer<typeof DocumentBase>;

export const Document = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    workspaceId: primitives.uuid,
    baseId: primitives.uuid,
    fileId: primitives.uuid,
    status: DocumentStatus,
    title: primitives.string,
    parser: primitives.string,
    chunkCount: primitives.nonnegativeInteger,
    error: primitives.nullableString,
    sourceKind: KnowledgeSourceKind,
    sourceUri: primitives.nullableString,
    sourceExternalId: primitives.nullableString,
    sourceTitle: primitives.nullableString,
    sourceAuthor: primitives.nullableString,
    sourceCreatedAt: primitives.nullableString,
    sourceUpdatedAt: primitives.nullableString,
    sourceVersion: primitives.nullableString,
    aclTags: z.array(primitives.string),
    authorityKind: DocumentAuthorityKind,
    authorityWorkspaceId: primitives.nullableUuid,
    authoritySubjectId: primitives.nullableString,
    // Opaque handle used by the owning human to issue explicit personal-scope
    // grants. Organization/workspace and legacy anchored personal rows are null.
    authorityId: z.string().uuid().nullable().optional(),
    visibility: DocumentVisibility,
    createdBy: primitives.nullableString,
    agentAccess: primitives.boolean,
    summary: primitives.nullableString,
    topics: z.array(primitives.string),
    curationStatus: DocumentCurationStatus,
    curation: DocumentCuration.nullable(),
    createdAt: primitives.string,
    updatedAt: primitives.string,
  }),
);

export type Document = z.infer<typeof Document>;

export const DocumentSearchResult = /* @__PURE__ */ defineSchema(() =>
  z.object({
    chunkId: primitives.uuid,
    // The workspace that ingested the document. Organization-authority results
    // may originate in another workspace in the same account; this identifier
    // is provenance and does not grant access to that workspace or its resources.
    workspaceId: primitives.uuid,
    documentId: primitives.uuid,
    baseId: primitives.uuid,
    fileId: primitives.uuid,
    title: primitives.string,
    text: primitives.string,
    score: z.number(),
    matchType: DocumentSearchMode,
    vectorScore: z.number().nullable(),
    keywordScore: z.number().nullable(),
    chunkIndex: primitives.nonnegativeInteger,
    metadata: z.record(primitives.string, z.unknown()),
    sourceKind: KnowledgeSourceKind,
    sourceUri: primitives.nullableString,
    sourceExternalId: primitives.nullableString,
    sourceTitle: primitives.nullableString,
    sourceAuthor: primitives.nullableString,
    sourceCreatedAt: primitives.nullableString,
    sourceUpdatedAt: primitives.nullableString,
    sourceVersion: primitives.nullableString,
    aclTags: z.array(primitives.string),
    authorityKind: DocumentAuthorityKind,
    authorityWorkspaceId: primitives.nullableUuid,
    authoritySubjectId: primitives.nullableString,
    citation: KnowledgeProviderCitation.nullable().optional(),
  }),
);

export type DocumentSearchResult = z.infer<typeof DocumentSearchResult>;

export const DocumentSearchResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    results: z.array(DocumentSearchResult),
  }),
);

export type DocumentSearchResponse = z.infer<typeof DocumentSearchResponse>;

export const IndexedDocumentSource = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: KnowledgeSourceKind,
    uri: primitives.nullableString,
    externalId: primitives.nullableString,
    title: primitives.nullableString,
    author: primitives.nullableString,
    createdAt: primitives.nullableString,
    updatedAt: primitives.nullableString,
    version: primitives.nullableString,
  }),
);

export type IndexedDocumentSource = z.infer<typeof IndexedDocumentSource>;

export const IndexedDocumentProvenance = /* @__PURE__ */ defineSchema(() =>
  z.object({
    ingestionWorkspaceId: primitives.uuid,
    baseId: primitives.uuid,
    fileId: primitives.uuid,
    authorityKind: DocumentAuthorityKind,
    authorityWorkspaceId: primitives.nullableUuid,
    authoritySubjectId: primitives.nullableString,
    createdBy: primitives.nullableString,
    createdAt: primitives.string,
    citation: KnowledgeProviderCitation.nullable().optional(),
  }),
);

export type IndexedDocumentProvenance = z.infer<typeof IndexedDocumentProvenance>;

export const IndexedDocumentSummary = /* @__PURE__ */ defineSchema(() =>
  z.object({
    id: primitives.uuid,
    title: primitives.string,
    parser: primitives.string,
    chunkCount: primitives.nonnegativeInteger,
    indexedAt: primitives.string,
    summary: primitives.nullableString,
    topics: z.array(primitives.string),
    source: IndexedDocumentSource,
    provenance: IndexedDocumentProvenance,
  }),
);

export type IndexedDocumentSummary = z.infer<typeof IndexedDocumentSummary>;

export const ListIndexedDocumentsRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    checkpoint: z.string().min(1).max(1_024).optional(),
    limit: z.number().int().positive().max(100).default(50),
  }),
);

export type ListIndexedDocumentsRequest = z.infer<typeof ListIndexedDocumentsRequest>;

export const ListIndexedDocumentsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    documents: z.array(IndexedDocumentSummary),
    nextCheckpoint: z.string().min(1).max(1_024),
    hasMore: primitives.boolean,
  }),
);

export type ListIndexedDocumentsResponse = z.infer<typeof ListIndexedDocumentsResponse>;

export const CreateDocumentBaseRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    name: primitives.nonEmptyString,
    description: z.string().optional(),
  }),
);

export type CreateDocumentBaseRequest = z.infer<typeof CreateDocumentBaseRequest>;

export const AddDocumentRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    fileId: primitives.uuid,
    title: z.string().min(1).optional(),
    sourceKind: KnowledgeSourceKind.optional(),
    sourceUri: z.string().min(1).optional(),
    sourceExternalId: z.string().min(1).optional(),
    sourceTitle: z.string().min(1).optional(),
    sourceAuthor: z.string().min(1).optional(),
    sourceCreatedAt: primitives.string.datetime({ offset: true }).optional(),
    sourceUpdatedAt: primitives.string.datetime({ offset: true }).optional(),
    sourceVersion: z.string().min(1).optional(),
    aclTags: z.array(primitives.nonEmptyString).optional(),
    authorityKind: DocumentAuthorityKind.optional(),
    visibility: DocumentVisibility.optional(),
    agentAccess: primitives.optionalBoolean,
  }),
);

export type AddDocumentRequest = z.infer<typeof AddDocumentRequest>;

// A knowledge drop: raw text or an already-uploaded file, with no required
// metadata. The server files it into the workspace Default base. When a
// curation provider is enabled, it may name, summarize, categorize, and
// (confidence permitting) move the document; provider=none leaves caller
// metadata and Default placement unchanged.
export const CreateKnowledgeDropRequest = /* @__PURE__ */ defineSchema(() =>
  z
    .object({
      text: z.string().min(1).max(2_000_000).optional(),
      fileId: primitives.optionalUuid,
      filename: z.string().min(1).optional(),
      title: z.string().min(1).optional(),
      authorityKind: DocumentAuthorityKind.optional(),
      visibility: DocumentVisibility.optional(),
      agentAccess: primitives.optionalBoolean,
    })
    .refine((value) => (value.text === undefined) !== (value.fileId === undefined), {
      message: "provide exactly one of text or fileId",
    }),
);

export type CreateKnowledgeDropRequest = z.infer<typeof CreateKnowledgeDropRequest>;

export const DocumentSearchRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    query: primitives.nonEmptyString,
    baseIds: z.array(primitives.uuid).optional(),
    mode: DocumentSearchMode.optional(),
    sourceKinds: z.array(KnowledgeSourceKind).optional(),
    authorityKinds: z.array(DocumentAuthorityKind).max(3).optional(),
    aclTags: z.array(primitives.nonEmptyString).optional(),
    limit: z.number().int().positive().max(50).default(5),
  }),
);

export type DocumentSearchRequest = z.infer<typeof DocumentSearchRequest>;
