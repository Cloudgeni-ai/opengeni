import { z } from "zod";
import * as primitives from "../primitives";
import { defineSchema } from "../define-schema";
import { DocumentAuthorityKind } from "./documents";

// Move a document (and its indexed chunks) to another base. With no explicit
// targetBaseId, applies the document's stored curation suggestion.
export const MoveDocumentRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    targetBaseId: primitives.optionalUuid,
  }),
);

export type MoveDocumentRequest = z.infer<typeof MoveDocumentRequest>;

export const DocumentAuthorityTuple = /* @__PURE__ */ defineSchema(() =>
  z.object({
    kind: DocumentAuthorityKind,
    workspaceId: primitives.nullableUuid,
    subjectId: primitives.nullableString,
    authorityId: primitives.nullableUuid,
  }),
);

export type DocumentAuthorityTuple = z.infer<typeof DocumentAuthorityTuple>;

export const ReclassifyDocumentAuthorityRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    operationId: primitives.uuid,
    expectedAuthority: DocumentAuthorityTuple,
    targetAuthorityKind: DocumentAuthorityKind,
  }),
);

export type ReclassifyDocumentAuthorityRequest = z.infer<typeof ReclassifyDocumentAuthorityRequest>;

export const DocumentAuthorityReclassification = /* @__PURE__ */ defineSchema(() =>
  z.object({
    operationId: primitives.uuid,
    documentId: primitives.uuid,
    previousAuthority: DocumentAuthorityTuple,
    authority: DocumentAuthorityTuple,
    createdAt: primitives.string.datetime({ offset: true }),
  }),
);

export type DocumentAuthorityReclassification = z.infer<typeof DocumentAuthorityReclassification>;

export const DOCUMENT_AUTHORITY_RECLASSIFICATION_LIST_DEFAULT_LIMIT = 50;

export const DOCUMENT_AUTHORITY_RECLASSIFICATION_LIST_MAX_LIMIT = 100;

export const DOCUMENT_AUTHORITY_RECLASSIFICATION_CURSOR_MAX_CHARS = 1_024;

export const ListDocumentAuthorityReclassificationsQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    limit: z.coerce
      .number()
      .int()
      .positive()
      .max(DOCUMENT_AUTHORITY_RECLASSIFICATION_LIST_MAX_LIMIT)
      .default(DOCUMENT_AUTHORITY_RECLASSIFICATION_LIST_DEFAULT_LIMIT),
    cursor: primitives.nonEmptyString
      .max(DOCUMENT_AUTHORITY_RECLASSIFICATION_CURSOR_MAX_CHARS)
      .optional(),
  }),
);

export type ListDocumentAuthorityReclassificationsQuery = z.infer<
  typeof ListDocumentAuthorityReclassificationsQuery
>;

export const ListDocumentAuthorityReclassificationsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    receipts: z.array(DocumentAuthorityReclassification),
    hasMore: primitives.boolean,
    nextCursor: primitives.string
      .max(DOCUMENT_AUTHORITY_RECLASSIFICATION_CURSOR_MAX_CHARS)
      .nullable(),
  }),
);

export type ListDocumentAuthorityReclassificationsResponse = z.infer<
  typeof ListDocumentAuthorityReclassificationsResponse
>;

export const RunDocumentDefaultCollectionBackfillRequest = /* @__PURE__ */ defineSchema(() =>
  z.object({
    runId: primitives.uuid,
    operationId: primitives.uuid,
    batchSize: z.number().int().min(1).max(100).default(50),
  }),
);

export type RunDocumentDefaultCollectionBackfillRequest = z.infer<
  typeof RunDocumentDefaultCollectionBackfillRequest
>;

export const DocumentDefaultCollectionBackfill = /* @__PURE__ */ defineSchema(() =>
  z.object({
    runId: primitives.uuid,
    operationId: primitives.uuid,
    status: z.enum(["running", "completed"]),
    lastWorkspaceId: primitives.nullableUuid,
    processedCount: primitives.nonnegativeInteger,
    createdCount: primitives.nonnegativeInteger,
    adoptedCount: primitives.nonnegativeInteger,
    completedAt: primitives.string.datetime({ offset: true }).nullable(),
  }),
);

export type DocumentDefaultCollectionBackfill = z.infer<typeof DocumentDefaultCollectionBackfill>;

export const DocumentDefaultCollectionBackfillRunAudit = /* @__PURE__ */ defineSchema(() =>
  DocumentDefaultCollectionBackfill.omit({
    operationId: true,
  }).extend({
    actorSubjectId: primitives.nonEmptyString,
    startedAt: primitives.string.datetime({ offset: true }),
    updatedAt: primitives.string.datetime({ offset: true }),
  }),
);

export type DocumentDefaultCollectionBackfillRunAudit = z.infer<
  typeof DocumentDefaultCollectionBackfillRunAudit
>;

export const DocumentDefaultCollectionBackfillOperationAudit = /* @__PURE__ */ defineSchema(() =>
  z.object({
    operationId: primitives.uuid,
    result: DocumentDefaultCollectionBackfill,
    createdAt: primitives.string.datetime({ offset: true }),
  }),
);

export type DocumentDefaultCollectionBackfillOperationAudit = z.infer<
  typeof DocumentDefaultCollectionBackfillOperationAudit
>;

export const DocumentDefaultCollectionBackfillReceiptAudit = /* @__PURE__ */ defineSchema(() =>
  z.object({
    workspaceId: primitives.uuid,
    baseId: primitives.uuid,
    outcome: z.enum(["created", "adopted"]),
    createdAt: primitives.string.datetime({ offset: true }),
  }),
);

export type DocumentDefaultCollectionBackfillReceiptAudit = z.infer<
  typeof DocumentDefaultCollectionBackfillReceiptAudit
>;

export const ListDocumentMigrationAuditQuery = ListDocumentAuthorityReclassificationsQuery;

export type ListDocumentMigrationAuditQuery = z.infer<typeof ListDocumentMigrationAuditQuery>;

export const ListDocumentDefaultCollectionBackfillRunsResponse = /* @__PURE__ */ defineSchema(() =>
  z.object({
    runs: z.array(DocumentDefaultCollectionBackfillRunAudit),
    hasMore: primitives.boolean,
    nextCursor: primitives.string
      .max(DOCUMENT_AUTHORITY_RECLASSIFICATION_CURSOR_MAX_CHARS)
      .nullable(),
  }),
);

export type ListDocumentDefaultCollectionBackfillRunsResponse = z.infer<
  typeof ListDocumentDefaultCollectionBackfillRunsResponse
>;

export const GetDocumentDefaultCollectionBackfillAuditQuery = /* @__PURE__ */ defineSchema(() =>
  z.object({
    limit: z.coerce
      .number()
      .int()
      .positive()
      .max(DOCUMENT_AUTHORITY_RECLASSIFICATION_LIST_MAX_LIMIT)
      .default(DOCUMENT_AUTHORITY_RECLASSIFICATION_LIST_DEFAULT_LIMIT),
    operationCursor: primitives.nonEmptyString
      .max(DOCUMENT_AUTHORITY_RECLASSIFICATION_CURSOR_MAX_CHARS)
      .optional(),
    receiptCursor: primitives.nonEmptyString
      .max(DOCUMENT_AUTHORITY_RECLASSIFICATION_CURSOR_MAX_CHARS)
      .optional(),
  }),
);

export type GetDocumentDefaultCollectionBackfillAuditQuery = z.infer<
  typeof GetDocumentDefaultCollectionBackfillAuditQuery
>;

export const DocumentDefaultCollectionBackfillAudit = /* @__PURE__ */ defineSchema(() =>
  z.object({
    run: DocumentDefaultCollectionBackfillRunAudit,
    operations: z.array(DocumentDefaultCollectionBackfillOperationAudit),
    receipts: z.array(DocumentDefaultCollectionBackfillReceiptAudit),
    operationsHasMore: primitives.boolean,
    operationsNextCursor: primitives.string
      .max(DOCUMENT_AUTHORITY_RECLASSIFICATION_CURSOR_MAX_CHARS)
      .nullable(),
    receiptsHasMore: primitives.boolean,
    receiptsNextCursor: primitives.string
      .max(DOCUMENT_AUTHORITY_RECLASSIFICATION_CURSOR_MAX_CHARS)
      .nullable(),
  }),
);

export type DocumentDefaultCollectionBackfillAudit = z.infer<
  typeof DocumentDefaultCollectionBackfillAudit
>;

export const OrganizationDocumentAuthorityReclassification = /* @__PURE__ */ defineSchema(() =>
  DocumentAuthorityReclassification.extend({
    actorSubjectId: primitives.nonEmptyString,
    requestWorkspaceId: primitives.uuid,
  }),
);

export type OrganizationDocumentAuthorityReclassification = z.infer<
  typeof OrganizationDocumentAuthorityReclassification
>;

export const ListOrganizationDocumentAuthorityReclassificationsResponse =
  /* @__PURE__ */ defineSchema(() =>
    z.object({
      receipts: z.array(OrganizationDocumentAuthorityReclassification),
      hasMore: primitives.boolean,
      nextCursor: primitives.string
        .max(DOCUMENT_AUTHORITY_RECLASSIFICATION_CURSOR_MAX_CHARS)
        .nullable(),
    }),
  );

export type ListOrganizationDocumentAuthorityReclassificationsResponse = z.infer<
  typeof ListOrganizationDocumentAuthorityReclassificationsResponse
>;
