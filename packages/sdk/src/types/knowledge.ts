// --- Documents -------------------------------------------------------------------

export type DocumentStatus = "queued" | "indexing" | "ready" | "failed";

export type KnowledgeSourceKind =
  | "manual_upload"
  | "meeting_transcript"
  | "repository"
  | "email"
  | "chat"
  | "document"
  | "web"
  | "other";

export type DocumentSearchMode = "hybrid" | "vector" | "keyword";

export type DocumentAuthorityKind = "organization" | "workspace" | "personal";

export type DocumentVisibility = "workspace" | "private";

export type DocumentCurationStatus = "none" | "pending" | "suggested" | "auto_filed" | "failed";

export type DocumentCuration = {
  suggestedBaseId: string | null;
  suggestedBaseName: string | null;
  confidence: number;
  reason: string | null;
  originalTitle: string | null;
  model: string | null;
};

export type DocumentBase = {
  id: string;
  workspaceId: string;
  name: string;
  description: string | null;
  createdAt: string;
  updatedAt: string;
};

export type Document = {
  id: string;
  workspaceId: string;
  baseId: string;
  fileId: string;
  status: DocumentStatus;
  title: string;
  parser: string;
  chunkCount: number;
  error: string | null;
  sourceKind: KnowledgeSourceKind;
  sourceUri: string | null;
  sourceExternalId: string | null;
  sourceTitle: string | null;
  sourceAuthor: string | null;
  sourceCreatedAt: string | null;
  sourceUpdatedAt: string | null;
  sourceVersion: string | null;
  aclTags: string[];
  authorityKind: DocumentAuthorityKind;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
  authorityId?: string | null | undefined;
  visibility: DocumentVisibility;
  createdBy: string | null;
  agentAccess: boolean;
  summary: string | null;
  topics: string[];
  curationStatus: DocumentCurationStatus;
  curation: DocumentCuration | null;
  createdAt: string;
  updatedAt: string;
};

export type DocumentSearchResult = {
  chunkId: string;
  workspaceId: string;
  documentId: string;
  baseId: string;
  fileId: string;
  title: string;
  text: string;
  score: number;
  matchType: DocumentSearchMode;
  vectorScore: number | null;
  keywordScore: number | null;
  chunkIndex: number;
  metadata: Record<string, unknown>;
  sourceKind: KnowledgeSourceKind;
  sourceUri: string | null;
  sourceExternalId: string | null;
  sourceTitle: string | null;
  sourceAuthor: string | null;
  sourceCreatedAt: string | null;
  sourceUpdatedAt: string | null;
  sourceVersion: string | null;
  aclTags: string[];
  authorityKind: DocumentAuthorityKind;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
};

export type CreateDocumentBaseRequest = {
  name: string;
  description?: string | undefined;
};

export type AddDocumentRequest = {
  fileId: string;
  title?: string | undefined;
  sourceKind?: KnowledgeSourceKind | undefined;
  sourceUri?: string | undefined;
  sourceExternalId?: string | undefined;
  sourceTitle?: string | undefined;
  sourceAuthor?: string | undefined;
  sourceCreatedAt?: string | undefined;
  sourceUpdatedAt?: string | undefined;
  sourceVersion?: string | undefined;
  aclTags?: string[] | undefined;
  authorityKind?: DocumentAuthorityKind | undefined;
  visibility?: DocumentVisibility | undefined;
  agentAccess?: boolean | undefined;
};

export type CreateKnowledgeDropRequest = {
  text?: string | undefined;
  fileId?: string | undefined;
  filename?: string | undefined;
  title?: string | undefined;
  authorityKind?: DocumentAuthorityKind | undefined;
  visibility?: DocumentVisibility | undefined;
  agentAccess?: boolean | undefined;
};

export type MoveDocumentRequest = {
  targetBaseId?: string | undefined;
};

export type DocumentAuthorityTuple = {
  kind: DocumentAuthorityKind;
  workspaceId: string | null;
  subjectId: string | null;
  authorityId: string | null;
};

export type ReclassifyDocumentAuthorityRequest = {
  operationId: string;
  expectedAuthority: DocumentAuthorityTuple;
  targetAuthorityKind: DocumentAuthorityKind;
};

export type DocumentAuthorityReclassification = {
  operationId: string;
  documentId: string;
  previousAuthority: DocumentAuthorityTuple;
  authority: DocumentAuthorityTuple;
  createdAt: string;
};

export type ListDocumentAuthorityReclassificationsOptions = {
  limit?: number | undefined;
  cursor?: string | undefined;
};

export type ListDocumentAuthorityReclassificationsResponse = {
  receipts: DocumentAuthorityReclassification[];
  hasMore: boolean;
  nextCursor: string | null;
};

export type RunDocumentDefaultCollectionBackfillRequest = {
  runId: string;
  operationId: string;
  batchSize?: number | undefined;
};

export type DocumentDefaultCollectionBackfill = {
  runId: string;
  operationId: string;
  status: "running" | "completed";
  lastWorkspaceId: string | null;
  processedCount: number;
  createdCount: number;
  adoptedCount: number;
  completedAt: string | null;
};

export type DocumentDefaultCollectionBackfillRunAudit = Omit<
  DocumentDefaultCollectionBackfill,
  "operationId"
> & {
  actorSubjectId: string;
  startedAt: string;
  updatedAt: string;
};

export type DocumentDefaultCollectionBackfillOperationAudit = {
  operationId: string;
  result: DocumentDefaultCollectionBackfill;
  createdAt: string;
};

export type DocumentDefaultCollectionBackfillReceiptAudit = {
  workspaceId: string;
  baseId: string;
  outcome: "created" | "adopted";
  createdAt: string;
};

export type ListDocumentDefaultCollectionBackfillRunsResponse = {
  runs: DocumentDefaultCollectionBackfillRunAudit[];
  hasMore: boolean;
  nextCursor: string | null;
};

export type DocumentDefaultCollectionBackfillAudit = {
  run: DocumentDefaultCollectionBackfillRunAudit;
  operations: DocumentDefaultCollectionBackfillOperationAudit[];
  receipts: DocumentDefaultCollectionBackfillReceiptAudit[];
  operationsHasMore: boolean;
  operationsNextCursor: string | null;
  receiptsHasMore: boolean;
  receiptsNextCursor: string | null;
};

export type GetDocumentDefaultCollectionBackfillAuditOptions = {
  limit?: number | undefined;
  operationCursor?: string | undefined;
  receiptCursor?: string | undefined;
};

export type OrganizationDocumentAuthorityReclassification = DocumentAuthorityReclassification & {
  actorSubjectId: string;
  requestWorkspaceId: string;
};

export type ListOrganizationDocumentAuthorityReclassificationsResponse = {
  receipts: OrganizationDocumentAuthorityReclassification[];
  hasMore: boolean;
  nextCursor: string | null;
};

export type DocumentSearchRequest = {
  query: string;
  baseIds?: string[] | undefined;
  mode?: DocumentSearchMode | undefined;
  sourceKinds?: KnowledgeSourceKind[] | undefined;
  authorityKinds?: DocumentAuthorityKind[] | undefined;
  aclTags?: string[] | undefined;
  limit?: number | undefined;
};

export type DocumentSearchResponse = {
  results: DocumentSearchResult[];
};

export type KnowledgeMemoryStatus =
  | "proposed"
  | "approved"
  | "rejected"
  | "active"
  | "superseded"
  | "archived";

export type KnowledgeMemoryKind =
  | "semantic"
  | "episodic"
  | "procedural"
  | "decision"
  | "preference";

export type KnowledgeSourceRef = {
  kind: "document_chunk" | "document" | "session_event" | "memory" | "external";
  id: string;
  uri?: string | undefined;
  title?: string | undefined;
  metadata?: Record<string, unknown> | undefined;
};

export type KnowledgeMemory = {
  id: string;
  workspaceId: string;
  status: KnowledgeMemoryStatus;
  kind: KnowledgeMemoryKind;
  scope: string;
  text: string;
  sourceRefs: KnowledgeSourceRef[];
  confidence: number;
  metadata: Record<string, unknown>;
  createdBySessionId: string | null;
  reviewedBy: string | null;
  reviewedAt: string | null;
  pinned: boolean;
  usageCount: number;
  lastUsedAt: string | null;
  supersedesId: string | null;
  supersededById: string | null;
  validFrom: string;
  validUntil: string | null;
  createdAt: string;
  updatedAt: string;
};

export type CreateKnowledgeMemoryRequest = {
  status?: KnowledgeMemoryStatus | undefined;
  kind?: KnowledgeMemoryKind | undefined;
  scope?: string | undefined;
  text: string;
  sourceRefs?: KnowledgeSourceRef[] | undefined;
  confidence?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
  createdBySessionId?: string | undefined;
  pinned?: boolean | undefined;
  replacesId?: string | undefined;
};

export type UpdateKnowledgeMemoryRequest = {
  status?: KnowledgeMemoryStatus | undefined;
  kind?: KnowledgeMemoryKind | undefined;
  scope?: string | undefined;
  text?: string | undefined;
  sourceRefs?: KnowledgeSourceRef[] | undefined;
  confidence?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
  reviewedBy?: string | undefined;
  pinned?: boolean | undefined;
};

export type KnowledgeMemorySearchRequest = {
  query?: string | undefined;
  status?: KnowledgeMemoryStatus | undefined;
  kind?: KnowledgeMemoryKind | undefined;
  scope?: string | undefined;
  limit?: number | undefined;
};

export type WorkspaceMemorySearchMode = "hybrid" | "vector" | "keyword";

export type WorkspaceMemorySearchRequest = {
  query: string;
  kind?: KnowledgeMemoryKind | undefined;
  limit?: number | undefined;
  mode?: WorkspaceMemorySearchMode | undefined;
};

export type WorkspaceMemorySearchResult = {
  memory: KnowledgeMemory;
  score: number;
  matchType: WorkspaceMemorySearchMode;
  vectorScore: number | null;
  keywordScore: number | null;
};

export type WorkspaceMemorySearchResponse = {
  results: WorkspaceMemorySearchResult[];
};
