import type {
  KnowledgeEntryBatchReviewRequest,
  KnowledgeEntryListRequest,
  KnowledgeEntryListResponse,
  KnowledgeEntryReach,
  KnowledgeEntryReachRecord,
  KnowledgeEntryRecord,
  KnowledgeEntryRestoreRequest,
  KnowledgeEntryReviewRequest,
  KnowledgeEntrySaveRequest,
  KnowledgeEntryWriteReceipt,
  KnowledgeOriginalFileDownload,
  KnowledgeReviewBatchListRequest,
  KnowledgeReviewBatchListResponse,
} from "../knowledge";
import type {
  AddDocumentRequest,
  CreateDocumentBaseRequest,
  CreateKnowledgeDropRequest,
  Document,
  DocumentBase,
  FileAsset,
  MoveDocumentRequest,
} from "../types";
import { IntegrationsApi } from "./integrations";

/** Documents, knowledge entries and their review. @internal */
export class KnowledgeApi extends IntegrationsApi {
  async createDocumentBase(
    workspaceId: string,
    request: CreateDocumentBaseRequest,
  ): Promise<DocumentBase> {
    return await this.requestJson<DocumentBase>(
      "POST",
      `/v1/workspaces/${workspaceId}/document-bases`,
      request,
    );
  }

  async getDocumentBase(workspaceId: string, baseId: string): Promise<DocumentBase> {
    return await this.requestJson<DocumentBase>(
      "GET",
      `/v1/workspaces/${workspaceId}/document-bases/${baseId}`,
    );
  }

  /** Index an uploaded file into the base. The file must be `ready`. */
  async addDocument(
    workspaceId: string,
    baseId: string,
    request: AddDocumentRequest,
  ): Promise<Document> {
    return await this.requestJson<Document>(
      "POST",
      `/v1/workspaces/${workspaceId}/document-bases/${baseId}/documents`,
      request,
    );
  }

  async listDocuments(workspaceId: string, baseId: string): Promise<Document[]> {
    return await this.requestJson<Document[]>(
      "GET",
      `/v1/workspaces/${workspaceId}/document-bases/${baseId}/documents`,
    );
  }

  /** Read the immutable source file through the Document's effective authority. */
  async getDocumentOriginalFile(workspaceId: string, documentId: string): Promise<FileAsset> {
    return await this.requestJson<FileAsset>(
      "GET",
      `/v1/workspaces/${workspaceId}/documents/${documentId}/original-file`,
    );
  }

  /**
   * Drop raw text or an already-uploaded file into the workspace's Default
   * base. When curation is enabled, it may name, summarize, categorize, and
   * (confidence permitting) file the document into the best-matching base;
   * provider=none leaves caller metadata and Default placement unchanged.
   */
  async createKnowledgeDrop(
    workspaceId: string,
    request: CreateKnowledgeDropRequest,
  ): Promise<Document> {
    return await this.requestJson<Document>(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/drops`,
      request,
    );
  }

  /**
   * Move a document (and its indexed chunks) to another base. With no
   * targetBaseId, applies the document's stored curation suggestion.
   */
  async moveDocument(
    workspaceId: string,
    documentId: string,
    request: MoveDocumentRequest = {},
  ): Promise<Document> {
    return await this.requestJson<Document>(
      "POST",
      `/v1/workspaces/${workspaceId}/documents/${documentId}/move`,
      request,
    );
  }

  /**
   * Delete a document from a base. Removes the document row and its indexed
   * chunks while leaving the uploaded file asset available for other uses.
   */
  async deleteDocument(workspaceId: string, baseId: string, documentId: string): Promise<void> {
    await this.requestVoid(
      "DELETE",
      `/v1/workspaces/${workspaceId}/document-bases/${baseId}/documents/${documentId}`,
    );
  }

  /** Unified retained sources, findings and groups. Only published entries are returned by default. */
  async listKnowledgeEntries(
    workspaceId: string,
    request: KnowledgeEntryListRequest = {},
  ): Promise<KnowledgeEntryListResponse> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/search`,
      request,
    );
  }

  async getKnowledgeEntry(
    workspaceId: string,
    entryId: string,
    options: {
      revisionId?: string;
      view?: "published" | "needs_review" | "archived" | "rejected";
    } = {},
  ): Promise<KnowledgeEntryRecord> {
    const search = new URLSearchParams();
    if (options.revisionId !== undefined) search.set("revisionId", options.revisionId);
    if (options.view !== undefined) search.set("view", options.view);
    const query = search.toString();
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}${query ? `?${query}` : ""}`,
    );
  }

  /** Open the original file associated with an accessible retained source revision. */
  async createKnowledgeFileDownloadUrl(
    workspaceId: string,
    entryId: string,
    revisionId?: string,
  ): Promise<KnowledgeOriginalFileDownload> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}/file/download-url`,
      revisionId ? { revisionId } : {},
    );
  }

  async saveKnowledgeEntry(
    workspaceId: string,
    request: KnowledgeEntrySaveRequest,
  ): Promise<KnowledgeEntryWriteReceipt> {
    return this.requestJson("POST", `/v1/workspaces/${workspaceId}/knowledge/entries`, request);
  }

  async reviewKnowledgeEntry(
    workspaceId: string,
    request: KnowledgeEntryReviewRequest,
  ): Promise<KnowledgeEntryWriteReceipt> {
    const { entryId, ...body } = request;
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}/review`,
      body,
    );
  }

  async listKnowledgeReviewBatches(
    workspaceId: string,
    options: KnowledgeReviewBatchListRequest = {},
  ): Promise<KnowledgeReviewBatchListResponse> {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(options))
      if (value !== undefined) query.set(key, String(value));
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/knowledge/review-groups?${query}`,
    );
  }

  /** Atomically review up to 100 selected entries, including their pending dependencies. */
  async reviewKnowledgeEntries(
    workspaceId: string,
    request: KnowledgeEntryBatchReviewRequest,
  ): Promise<{ receipts: KnowledgeEntryWriteReceipt[] }> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/review`,
      request,
    );
  }

  async listKnowledgeEntryHistory(
    workspaceId: string,
    entryId: string,
    beforeRevision?: number,
  ): Promise<{
    entries: KnowledgeEntryListResponse["entries"];
    beforeRevision: number | null;
  }> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}/history${beforeRevision ? `?beforeRevision=${beforeRevision}` : ""}`,
    );
  }

  async restoreKnowledgeEntry(
    workspaceId: string,
    request: KnowledgeEntryRestoreRequest,
  ): Promise<KnowledgeEntryWriteReceipt> {
    const { entryId, ...body } = request;
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}/restore`,
      body,
    );
  }

  async archiveKnowledgeEntry(
    workspaceId: string,
    entryId: string,
    request: {
      operationId: string;
      expectedVersion: number;
    },
  ): Promise<KnowledgeEntryWriteReceipt> {
    return this.requestJson(
      "POST",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${entryId}/archive`,
      request,
    );
  }

  /** Where an organization or personal Knowledge entry works besides the
   * workspace it was added in, and whether the caller may change it. */
  async getKnowledgeEntryReach(
    workspaceId: string,
    entryId: string,
  ): Promise<KnowledgeEntryReachRecord> {
    return this.requestJson(
      "GET",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${encodeURIComponent(entryId)}/reach`,
    );
  }

  /** Choose where an entry works. Organization: every shared workspace
   * (`null`) or the listed ones, plus members' Personal workspaces when
   * switched on. Personal: the owner's listed workspaces, or all (`null`). */
  async updateKnowledgeEntryReach(
    workspaceId: string,
    entryId: string,
    reach: KnowledgeEntryReach,
  ): Promise<KnowledgeEntryReachRecord> {
    return this.requestJson(
      "PUT",
      `/v1/workspaces/${workspaceId}/knowledge/entries/${encodeURIComponent(entryId)}/reach`,
      reach,
    );
  }
}
