import type {
  DocumentAuthorityKind,
  DocumentSearchMode,
  DocumentStatus,
  KnowledgeSourceKind,
  ReclassifyDocumentAuthorityRequest,
  RunDocumentDefaultCollectionBackfillRequest,
} from "@opengeni/contracts";

export type ParsedDocument = {
  text: string;
  metadata?: Record<string, unknown>;
};

export type DocumentChunk = {
  text: string;
  metadata: Record<string, unknown>;
};

/** How one embedding call is sent. */
export type DocumentEmbedOptions = {
  /**
   * False sends each request to the provider exactly once: the client does not
   * try again after a rate limit, a server error, a timeout or a dropped
   * connection. For a caller whose own queue owns when to retry and how much
   * it may send, such as Knowledge indexing. Default: the client's retries.
   */
  retry?: boolean;
  /**
   * Aborts the call: the request in flight is dropped and the call rejects,
   * and no further request of the same call is started. For a caller that has
   * a deadline of its own. An embedder that makes no request may ignore it.
   */
  signal?: AbortSignal;
};

export type DocumentEmbedder = {
  model: string;
  dimensions: number;
  /**
   * False when this embedder cannot make any request, for example a provider
   * with no credential. Callers leave indexing queued instead of retrying a
   * request that can only fail. Absent means available.
   */
  readonly available?: boolean;
  /**
   * True when embeddings are computed in this process and no text is sent
   * anywhere, so EU-only inference needs no route for them.
   */
  readonly local?: boolean;
  /**
   * The URL texts are sent to, for EU-only inference: a residency
   * declaration covers only the endpoint it names. Absent for a local
   * embedder.
   */
  readonly endpoint?: string;
  embedMany: (texts: string[], options?: DocumentEmbedOptions) => Promise<number[][]>;
  embedQuery: (text: string) => Promise<number[]>;
};

export type DocumentCurationCandidateBase = {
  id: string;
  name: string;
  description: string | null;
};

export type DocumentCurationInput = {
  /** Parsed document text, clipped to DOCUMENT_CURATION_MAX_INPUT_CHARS. */
  text: string;
  filename: string;
  /** Current (usually filename-derived) title. */
  title: string;
  /** Candidate bases the document could be filed into (never its current base). */
  bases: DocumentCurationCandidateBase[];
};

export type DocumentCurationOutcome = {
  title: string | null;
  summary: string | null;
  sourceKind: KnowledgeSourceKind | null;
  topics: string[];
  targetBaseId: string | null;
  confidence: number;
  reason: string | null;
};

export type DocumentCurator = {
  model: string;
  curate: (input: DocumentCurationInput) => Promise<DocumentCurationOutcome>;
};

/**
 * Read-scoping for document queries. Fail-closed: when a caller supplies no
 * filter, private documents are invisible (only their creator may see them,
 * and only by passing their subject id).
 */
export type DocumentAccessFilter = {
  /** Grant subject id of the human viewer; null/undefined hides private docs. */
  viewerSubjectId?: string | null | undefined;
  /**
   * Agent retrieval surface: only agent-enabled documents. Workspace-visible
   * documents are available to every agent; private documents are available
   * only when the agent carries the creating subject as its viewer subject.
   */
  agentOnly?: boolean | undefined;
  /** Exact attempt whose grant snapshot must be revalidated in the content query. */
  authorizedPersonalAttempt?:
    | {
        accountId: string;
        workspaceId: string;
        sessionId: string;
        attemptId: string;
      }
    | undefined;
};

export type DocumentAuthority = {
  kind: DocumentAuthorityKind;
  workspaceId: string | null;
  subjectId: string | null;
};

/** JSON-safe projection of the opaque capability minted by the API access layer. */
export type DocumentAccountAdminAuthorization = Readonly<{
  authorizationId: string;
  accountId: string;
  actorSubjectId: string;
  permission: "account:admin";
}>;

export type ReclassifyDocumentAuthorityInput = ReclassifyDocumentAuthorityRequest & {
  accountId: string;
  workspaceId: string;
  documentId: string;
  actorSubjectId: string;
  accountAdminAuthorization: DocumentAccountAdminAuthorization | null;
};

export type RunDocumentDefaultCollectionBackfillInput =
  RunDocumentDefaultCollectionBackfillRequest & {
    accountId: string;
    workspaceId: string;
    actorSubjectId: string;
    accountAdminAuthorization: DocumentAccountAdminAuthorization;
  };

export type DocumentMigrationAuditInput = {
  accountId: string;
  workspaceId: string;
  actorSubjectId: string;
  accountAdminAuthorization: DocumentAccountAdminAuthorization;
  limit?: number | undefined;
  cursor?: string | undefined;
};

export type AgentDocumentAuthorityContext = {
  sessionId: string;
  attemptId: string;
};

export type DocumentInventoryStatusCounts = Record<DocumentStatus, number>;

export type DocumentInventorySourceKindCounts = Record<KnowledgeSourceKind, number>;

export type DocumentInventoryAuthorityKindCounts = Record<DocumentAuthorityKind, number>;

export type DocumentInventory = {
  baseCount: number;
  bases: Array<{
    id: string;
    name: string;
    visibleDocumentCount: number;
    statusCounts: DocumentInventoryStatusCounts;
    latestUpdatedAt: string | null;
  }>;
  visibleDocumentCount: number;
  statusCounts: DocumentInventoryStatusCounts;
  sourceKindCounts: DocumentInventorySourceKindCounts;
  authorityKindCounts: DocumentInventoryAuthorityKindCounts;
  latestUpdatedAt: string | null;
  topics: Array<{ name: string; documentCount: number }>;
  topicsTruncated: boolean;
};

export type DocumentInventoryInput = {
  baseLimit: number;
  topicLimit: number;
  topicMaxChars: number;
  access?: DocumentAccessFilter | undefined;
};

export const DOCUMENT_INVENTORY_MAX_BASE_LIMIT = 100;

export const DOCUMENT_INVENTORY_MAX_TOPIC_LIMIT = 100;

export const DOCUMENT_INVENTORY_MAX_TOPIC_CHARS = 256;

export type DocumentSearchInput = {
  accountId: string;
  workspaceId: string;
  query: string;
  baseIds?: string[] | undefined;
  limit?: number | undefined;
  mode?: DocumentSearchMode | undefined;
  sourceKinds?: KnowledgeSourceKind[] | undefined;
  authorityKinds?: DocumentAuthorityKind[] | undefined;
  aclTags?: string[] | undefined;
  access?: DocumentAccessFilter | undefined;
};

export type EffectiveDocumentSearchInput = Omit<DocumentSearchInput, "access"> & {
  /** Immutable human subject accepted for the logical request/turn. */
  initiatingSubjectId: string;
  /** Agent retrieval additionally enforces documents.agent_access. */
  surface: "human" | "agent";
  agentAuthority?: AgentDocumentAuthorityContext | undefined;
};

export type ListEffectiveIndexedDocumentsInput = {
  accountId: string;
  workspaceId: string;
  /** Immutable human subject accepted for the logical request/turn. */
  initiatingSubjectId: string;
  checkpoint?: string | undefined;
  limit?: number | undefined;
  agentAuthority?: AgentDocumentAuthorityContext | undefined;
};

export type EffectiveKnowledgeBrowseInput = {
  accountId: string;
  workspaceId: string;
  /** Immutable human subject accepted for the logical request/turn. */
  initiatingSubjectId: string;
  /** Human inspection bypasses agent_access but still uses exact subject/RLS authority. */
  surface?: "human" | "agent" | undefined;
  /** Omit to browse top-level documents; pass a document record id for chunks. */
  parentId?: string | undefined;
  topic?: string | undefined;
  sourceKinds?: KnowledgeSourceKind[] | undefined;
  cursor?: string | undefined;
  limit?: number | undefined;
  agentAuthority?: AgentDocumentAuthorityContext | undefined;
};
