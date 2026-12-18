export { knowledgeIndexChunks } from "./knowledge-index";
export type { KnowledgeIndexChunk } from "./knowledge-index";
import { deploymentAzureEntraCredential, type Settings } from "@opengeni/config";
import { sharedAzureEntraAccessTokenSource } from "@opengeni/network/azure-entra";
import {
  KnowledgeProviderCitation,
  type KnowledgeProviderCitation as KnowledgeProviderCitationValue,
  type AddDocumentRequest,
  CreateDocumentBaseRequest,
  Document,
  DocumentAuthorityKind,
  DocumentAuthorityReclassification,
  ListDocumentAuthorityReclassificationsResponse,
  DocumentBase,
  DocumentCuration,
  DocumentCurationStatus,
  DocumentSearchMode,
  DocumentSearchResult,
  DocumentStatus,
  DocumentVisibility,
  FileAsset,
  IndexedDocumentSummary,
  KnowledgeBrowseResponse,
  KnowledgeRecord,
  KnowledgeSearchResult,
  KnowledgeSearchResponse,
  KnowledgeSourceKind,
  ListIndexedDocumentsResponse,
  type ReclassifyDocumentAuthorityRequest,
  type RunDocumentDefaultCollectionBackfillRequest,
  DocumentDefaultCollectionBackfill,
  DocumentDefaultCollectionBackfillAudit,
  DocumentDefaultCollectionBackfillOperationAudit,
  DocumentDefaultCollectionBackfillReceiptAudit,
  DocumentDefaultCollectionBackfillRunAudit,
  ListDocumentDefaultCollectionBackfillRunsResponse,
  ListOrganizationDocumentAuthorityReclassificationsResponse,
  OrganizationDocumentAuthorityReclassification,
} from "@opengeni/contracts";
import {
  claimKnowledgeDocumentPreparation,
  completeKnowledgeDocumentPreparation,
  currentCreditDebitAttribution,
  createPersonalDocumentAuthority,
  getFilesForSubject,
  resolveDocumentOriginalFileForSubject,
  rlsContextForWorkspace,
  setSubjectRlsContext,
  withRlsContext,
  withWorkspaceRls,
  withWorkspaceSubjectRls,
  type Database,
} from "@opengeni/db";
import * as schema from "@opengeni/db/schema";
import { retryWhileMissing, type ObjectStorage } from "@opengeni/storage";
import { createHash, randomUUID } from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import type OpenAI from "openai";
import {
  KNOWLEDGE_BROWSE_CURSOR_MAX_CHARS,
  KNOWLEDGE_BROWSE_MAX_LIMIT,
  KNOWLEDGE_BROWSE_MAX_RESPONSE_BYTES,
  KNOWLEDGE_SEARCH_MAX_RESPONSE_BYTES,
  KNOWLEDGE_SEARCH_MAX_FLOOR_OMISSIONS,
  KNOWLEDGE_SEARCH_MAX_RESULTS,
  KNOWLEDGE_SEARCH_MIN_KEYWORD_SCORE,
  KNOWLEDGE_SEARCH_MIN_VECTOR_SCORE,
  KNOWLEDGE_SEARCH_TOKEN_ESTIMATE_BYTES_PER_TOKEN,
} from "@opengeni/contracts";
import { projectKnowledgeRecord } from "./knowledge-projection";
import { knowledgeIndexChunks } from "./knowledge-index";
import { errorMessage } from "@opengeni/contracts/values";

export { projectKnowledgeRecord } from "./knowledge-projection";

export const DEFAULT_DOCUMENT_PARSER = "liteparse";
export const DEFAULT_DOCUMENT_EMBEDDING_MODEL = "text-embedding-3-large";
export const DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS = 3072;
export const DEFAULT_DOCUMENT_CHUNK_SIZE = 1200;
export const DEFAULT_DOCUMENT_CHUNK_OVERLAP = 160;
export const DEFAULT_DOCUMENT_CURATION_MODEL = "gpt-4o-mini";
// Curator input is a preview, not the whole document — enough to name and
// classify without paying for a full-document prompt on every drop.
export const DOCUMENT_CURATION_MAX_INPUT_CHARS = 24_000;
export const DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES = 1024;
export const DOCUMENT_INDEX_CHECKPOINT_MAX_CHARS = 1_024;
// A base move is applied automatically only at or above this curator
// confidence; below it the suggestion is surfaced for human review instead.
export const DOCUMENT_CURATION_AUTO_FILE_CONFIDENCE = 0.75;
// The per-workspace default base: where knowledge drops land (created on
// first drop) and stay unless configured curation files them into a topical base.
export const DEFAULT_BASE_NAME = "Default";
export const DEFAULT_BASE_DESCRIPTION = "Default base for dropped files and notes.";

export type ParsedDocument = {
  text: string;
  metadata?: Record<string, unknown>;
};

export type DocumentChunk = {
  text: string;
  metadata: Record<string, unknown>;
};

export type DocumentParser = {
  name: string;
  parse: (bytes: Uint8Array, file: FileAsset) => Promise<ParsedDocument>;
};

export type DocumentChunker = {
  chunk: (parsed: ParsedDocument, file: FileAsset) => DocumentChunk[];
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

/** What the provider reported for one embeddings request it answered. */
export type EmbeddingRequestUsage = {
  model: string;
  /** Where the request went; null for an embedder that sends nothing. */
  endpoint: string | null;
  /** Texts in this request (a call is split into requests of at most 64). */
  inputs: number;
  /** Null when the provider sent no usage report. */
  inputTokens: number | null;
  totalTokens: number | null;
};

export type EmbeddingUsageSink = (usage: EmbeddingRequestUsage) => void;

const embeddingUsageSinks = new AsyncLocalStorage<EmbeddingUsageSink>();

/**
 * Report every provider embeddings request made while `fn` runs to `sink`,
 * so the caller that knows who the work is for can record it. Reporting
 * never changes the request or its result; a sink must not throw or block.
 */
export function withEmbeddingUsageSink<T>(sink: EmbeddingUsageSink, fn: () => T): T {
  return embeddingUsageSinks.run(sink, fn);
}

function reportEmbeddingUsage(usage: EmbeddingRequestUsage): void {
  try {
    embeddingUsageSinks.getStore()?.(usage);
  } catch {
    // Usage reporting never fails an embedding.
  }
}

function embeddingTokenCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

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

export type DocumentServices = {
  parser: DocumentParser;
  chunker: DocumentChunker;
  embedder: DocumentEmbedder;
  /** Optional: names/summarizes/categorizes dropped documents during indexing. */
  curator?: DocumentCurator | undefined;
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

const DOCUMENT_INVENTORY_MAX_BASE_LIMIT = 100;
const DOCUMENT_INVENTORY_MAX_TOPIC_LIMIT = 100;
const DOCUMENT_INVENTORY_MAX_TOPIC_CHARS = 256;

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

export class LiteParseDocumentParser implements DocumentParser {
  readonly name = DEFAULT_DOCUMENT_PARSER;
  private parseQueue: Promise<void> = Promise.resolve();

  async parse(bytes: Uint8Array, file: FileAsset): Promise<ParsedDocument> {
    const text = isTextLike(file)
      ? Buffer.from(bytes).toString("utf8")
      : await this.parseWithLiteParse(bytes);
    if (!text.trim()) {
      throw new Error(`Parsed document is empty: ${file.filename}`);
    }
    return {
      text,
      metadata: {
        parser: this.name,
        filename: file.filename,
        contentType: file.contentType,
      },
    };
  }

  private async parseWithLiteParse(bytes: Uint8Array): Promise<string> {
    return await this.enqueueParse(async () => {
      const { LiteParse } = await import("@llamaindex/liteparse");
      const parser = new LiteParse({ ocrEnabled: true, numWorkers: 1, quiet: true });
      const result = await parser.parse(Buffer.from(bytes));
      const text = typeof result?.text === "string" ? result.text : "";
      return text;
    });
  }

  private async enqueueParse<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.parseQueue;
    let release: () => void = () => undefined;
    this.parseQueue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous.catch(() => undefined);
    try {
      return await task();
    } finally {
      release();
    }
  }
}

export class RecursiveTextChunker implements DocumentChunker {
  constructor(
    private readonly maxChars = DEFAULT_DOCUMENT_CHUNK_SIZE,
    private readonly overlapChars = DEFAULT_DOCUMENT_CHUNK_OVERLAP,
  ) {
    if (overlapChars >= maxChars) {
      throw new Error("document chunk overlap must be smaller than chunk size");
    }
  }

  chunk(parsed: ParsedDocument, file: FileAsset): DocumentChunk[] {
    return chunkText(parsed.text, this.maxChars, this.overlapChars).map((text, index) => ({
      text,
      metadata: {
        ...parsed.metadata,
        filename: file.filename,
        contentType: file.contentType,
        chunkIndex: index,
      },
    }));
  }
}

/**
 * How a document model provider signs in: a static key, or an access token
 * fetched before each request, such as a cached Microsoft Entra token for
 * the deployment's own identity. `discard` drops a token the provider
 * rejected, so the next request signs in again.
 */
export type DocumentModelCredential =
  | string
  | { (): Promise<string>; discard?(token: string): void };

/** One provider's credential as an OpenAI client uses it. */
class ProviderSignIn {
  private lastToken: string | undefined;
  readonly credential: DocumentModelCredential | undefined;

  /** `null` means no credential at all, not the OPENAI_API_KEY fallback. */
  constructor(credential: DocumentModelCredential | null | undefined) {
    this.credential = credential === null ? undefined : (credential ?? process.env.OPENAI_API_KEY);
  }

  /** The OpenAI client's API key: the key, or a function it calls before each request. */
  clientApiKey(): string | (() => Promise<string>) | undefined {
    const credential = this.credential;
    return typeof credential === "function"
      ? async () => (this.lastToken = await credential())
      : credential;
  }

  /** Forgets a token the provider rejected. */
  rejected(error: unknown): void {
    const credential = this.credential;
    if (typeof credential === "function" && this.lastToken && hasStatus(error, 401))
      credential.discard?.(this.lastToken);
  }
}

function hasStatus(error: unknown, status: number): boolean {
  return (
    typeof error === "object" && error !== null && (error as { status?: unknown }).status === status
  );
}

export class OpenAIEmbeddingProvider implements DocumentEmbedder {
  private clientPromise: Promise<OpenAI> | null = null;
  private readonly signIn: ProviderSignIn;
  private readonly baseURL: string | undefined;

  constructor(args: {
    /** A key or token source; `null` for none, without the OPENAI_API_KEY fallback. */
    apiKey?: DocumentModelCredential | null | undefined;
    baseURL?: string | undefined;
    defaultHeaders?: Record<string, string> | undefined;
    defaultQuery?: Record<string, string> | undefined;
    model?: string | undefined;
    dimensions?: number | undefined;
  }) {
    this.signIn = new ProviderSignIn(args.apiKey);
    this.baseURL = args.baseURL;
    this.defaultHeaders = args.defaultHeaders;
    this.defaultQuery = args.defaultQuery;
    this.model = args.model ?? DEFAULT_DOCUMENT_EMBEDDING_MODEL;
    this.dimensions = args.dimensions ?? DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS;
    // Where the OpenAI SDK sends without a configured base URL.
    this.endpoint = args.baseURL ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1";
  }

  readonly model: string;
  readonly dimensions: number;
  readonly endpoint: string;
  private readonly defaultHeaders: Record<string, string> | undefined;
  private readonly defaultQuery: Record<string, string> | undefined;

  /** Without a credential every request fails before reaching the provider. */
  get available(): boolean {
    return Boolean(this.signIn.credential);
  }

  async embedMany(texts: string[], options?: DocumentEmbedOptions): Promise<number[][]> {
    if (texts.length === 0) return [];
    const out: number[][] = [];
    for (let start = 0; start < texts.length; start += 64) {
      const batch = texts.slice(start, start + 64);
      const client = await this.openai();
      const response = await client.embeddings
        .create(
          { model: this.model, input: batch, dimensions: this.dimensions },
          {
            // One HTTP attempt; without it the client retries on its own clock.
            ...(options?.retry === false ? { maxRetries: 0 } : {}),
            // The client rejects at once on a signal that is already aborted.
            ...(options?.signal ? { signal: options.signal } : {}),
          },
        )
        .catch((error: unknown) => {
          this.signIn.rejected(error);
          throw error;
        });
      // The provider answered, so it billed this request.
      const usage = (response as { usage?: { prompt_tokens?: unknown; total_tokens?: unknown } })
        .usage;
      reportEmbeddingUsage({
        model: this.model,
        endpoint: this.endpoint,
        inputs: batch.length,
        inputTokens: embeddingTokenCount(usage?.prompt_tokens),
        totalTokens: embeddingTokenCount(usage?.total_tokens),
      });
      for (const item of response.data) {
        out.push(validateEmbedding(item.embedding, this.dimensions, this.model));
      }
    }
    return out;
  }

  async embedQuery(text: string): Promise<number[]> {
    const [embedding] = await this.embedMany([text]);
    if (!embedding) {
      throw new Error("Embedding provider returned no query embedding");
    }
    return embedding;
  }

  private async openai(): Promise<OpenAI> {
    const apiKey = this.signIn.clientApiKey();
    if (!apiKey) {
      throw new Error("OpenAI document embeddings require an API key");
    }
    this.clientPromise ??= import("openai").then(
      ({ default: OpenAIClient }) =>
        new OpenAIClient({
          apiKey,
          ...(this.baseURL ? { baseURL: this.baseURL } : {}),
          ...(this.defaultQuery ? { defaultQuery: this.defaultQuery } : {}),
          ...(this.defaultHeaders ? { defaultHeaders: this.defaultHeaders } : {}),
        }),
    );
    return await this.clientPromise;
  }
}

export class DeterministicEmbeddingProvider implements DocumentEmbedder {
  readonly local = true;
  constructor(
    readonly dimensions = DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS,
    readonly model = `deterministic-local-${dimensions}`,
  ) {}

  async embedMany(texts: string[]): Promise<number[][]> {
    return texts.map((text) => deterministicEmbedding(text, this.dimensions));
  }

  async embedQuery(text: string): Promise<number[]> {
    return deterministicEmbedding(text, this.dimensions);
  }
}

/**
 * Deterministic no-network curation: first meaningful line becomes the title,
 * the opening text becomes the summary, and the kind is guessed from the
 * filename/content type. Never proposes a base move (confidence 0). Used as
 * the `heuristic` provider and as the in-pipeline fallback when the LLM
 * curator fails — a drop must always end up named and summarized.
 */
export function heuristicCuration(
  input: DocumentCurationInput,
  contentType = "application/octet-stream",
): DocumentCurationOutcome {
  const firstLine = input.text
    .split("\n")
    .map((line) => line.replace(/^[#>\s*-]+/, "").trim())
    .find((line) => line.length >= 3);
  const title = (firstLine ?? input.title).slice(0, 120).trim() || input.title;
  const summaryWindow = input.text.replace(/\s+/g, " ").trim().slice(0, 360);
  const summary =
    summaryWindow.length === 360 ? `${summaryWindow.slice(0, 357)}...` : summaryWindow;
  return {
    title,
    summary: summary || null,
    sourceKind: heuristicSourceKind(input.filename, contentType),
    topics: [],
    targetBaseId: null,
    confidence: 0,
    reason: null,
  };
}

function heuristicSourceKind(rawFilename: string, rawContentType: string): KnowledgeSourceKind {
  const filename = rawFilename.toLowerCase();
  const contentType = rawContentType.toLowerCase();
  if (filename.endsWith(".eml") || contentType === "message/rfc822") return "email";
  if (filename.endsWith(".vtt") || filename.endsWith(".srt") || filename.includes("transcript")) {
    return "meeting_transcript";
  }
  if (contentType === "text/html") return "web";
  if (contentType === "application/pdf" || filename.endsWith(".docx") || filename.endsWith(".md")) {
    return "document";
  }
  return "manual_upload";
}

export class HeuristicCurationProvider implements DocumentCurator {
  readonly model = "heuristic";

  async curate(input: DocumentCurationInput): Promise<DocumentCurationOutcome> {
    return heuristicCuration(input);
  }
}

const CURATION_SYSTEM_PROMPT = [
  "You organize a team knowledge base. Given the beginning of a dropped document",
  "and the list of existing collections (bases), return STRICT JSON with keys:",
  '"title" (concise, specific, <= 120 chars, no filename extensions),',
  '"summary" (2-3 sentences, plain prose, what the document is and why it matters),',
  '"sourceKind" (one of: manual_upload, meeting_transcript, repository, email, chat, document, web, other),',
  '"topics" (3-6 short lowercase tags),',
  '"targetBaseId" (the id of the best-fitting existing base, or null if none fits),',
  '"confidence" (0..1 — how sure you are the document belongs in targetBaseId),',
  '"reason" (one sentence explaining the filing choice).',
  "Only pick a targetBaseId from the provided list. If the document fits no base",
  "well, return targetBaseId null and confidence 0. Respond with JSON only.",
].join(" ");

export class OpenAICurationProvider implements DocumentCurator {
  private clientPromise: Promise<OpenAI> | null = null;
  private readonly signIn: ProviderSignIn;
  private readonly baseURL: string | undefined;
  private readonly defaultHeaders: Record<string, string> | undefined;
  private readonly defaultQuery: Record<string, string> | undefined;
  readonly model: string;

  constructor(args: {
    /** A key or token source; `null` for none, without the OPENAI_API_KEY fallback. */
    apiKey?: DocumentModelCredential | null | undefined;
    baseURL?: string | undefined;
    defaultHeaders?: Record<string, string> | undefined;
    defaultQuery?: Record<string, string> | undefined;
    model?: string | undefined;
  }) {
    this.signIn = new ProviderSignIn(args.apiKey);
    this.baseURL = args.baseURL;
    this.defaultHeaders = args.defaultHeaders;
    this.defaultQuery = args.defaultQuery;
    this.model = args.model ?? DEFAULT_DOCUMENT_CURATION_MODEL;
  }

  async curate(input: DocumentCurationInput): Promise<DocumentCurationOutcome> {
    const client = await this.openai();
    const response = await client.chat.completions
      .create({
        model: this.model,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: CURATION_SYSTEM_PROMPT },
          {
            role: "user",
            content: JSON.stringify({
              filename: input.filename,
              currentTitle: input.title,
              bases: input.bases,
              text: input.text,
            }),
          },
        ],
      })
      .catch((error: unknown) => {
        this.signIn.rejected(error);
        throw error;
      });
    const raw = response.choices[0]?.message?.content;
    if (!raw) {
      throw new Error("curation model returned no content");
    }
    return parseCurationOutcome(raw, input.bases);
  }

  private async openai(): Promise<OpenAI> {
    const apiKey = this.signIn.clientApiKey();
    if (!apiKey) {
      throw new Error("OpenAI document curation requires an API key");
    }
    this.clientPromise ??= import("openai").then(
      ({ default: OpenAIClient }) =>
        new OpenAIClient({
          apiKey,
          ...(this.baseURL ? { baseURL: this.baseURL } : {}),
          ...(this.defaultQuery ? { defaultQuery: this.defaultQuery } : {}),
          ...(this.defaultHeaders ? { defaultHeaders: this.defaultHeaders } : {}),
        }),
    );
    return await this.clientPromise;
  }
}

/** Parse + clamp model output; a targetBaseId outside the candidate list is dropped. */
export function parseCurationOutcome(
  raw: string,
  bases: DocumentCurationCandidateBase[],
): DocumentCurationOutcome {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("curation model returned non-object JSON");
  }
  const record = parsed as Record<string, unknown>;
  const knownBase = bases.find((base) => base.id === record.targetBaseId);
  const confidence =
    typeof record.confidence === "number" && Number.isFinite(record.confidence)
      ? Math.min(1, Math.max(0, record.confidence))
      : 0;
  return {
    title:
      cleanString(typeof record.title === "string" ? record.title.slice(0, 200) : null) ?? null,
    summary:
      cleanString(typeof record.summary === "string" ? record.summary.slice(0, 2000) : null) ??
      null,
    sourceKind:
      typeof record.sourceKind === "string"
        ? normalizeKnowledgeSourceKind(record.sourceKind)
        : null,
    topics: cleanStringArray(
      Array.isArray(record.topics)
        ? record.topics.filter((topic): topic is string => typeof topic === "string").slice(0, 8)
        : [],
    ).map((topic) => topic.toLowerCase().slice(0, 60)),
    targetBaseId: knownBase?.id ?? null,
    confidence: knownBase ? confidence : 0,
    reason:
      cleanString(typeof record.reason === "string" ? record.reason.slice(0, 500) : null) ?? null,
  };
}

/** The deployment's configured document embedder, as Knowledge uses it. */
export function createDocumentEmbedder(settings?: Settings): DocumentEmbedder {
  const dimensions = settings?.documentEmbeddingDimensions ?? DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS;
  return settings?.documentEmbeddingProvider === "deterministic"
    ? new DeterministicEmbeddingProvider(dimensions, settings.documentEmbeddingModel)
    : new OpenAIEmbeddingProvider({
        ...documentOpenAIEmbeddingConfig(settings),
        model: settings?.documentEmbeddingModel ?? DEFAULT_DOCUMENT_EMBEDDING_MODEL,
        dimensions,
      });
}

export function createDocumentServices(
  settings?: Settings,
  overrides: Partial<DocumentServices> = {},
): DocumentServices {
  return {
    parser: overrides.parser ?? new LiteParseDocumentParser(),
    chunker:
      overrides.chunker ??
      new RecursiveTextChunker(
        settings?.documentChunkSize ?? DEFAULT_DOCUMENT_CHUNK_SIZE,
        settings?.documentChunkOverlap ?? DEFAULT_DOCUMENT_CHUNK_OVERLAP,
      ),
    embedder: overrides.embedder ?? createDocumentEmbedder(settings),
    curator: overrides.curator ?? createDocumentCurator(settings),
  };
}

function createDocumentCurator(settings?: Settings): DocumentCurator | undefined {
  const provider = settings?.documentCurationProvider ?? "openai";
  if (provider === "none") return undefined;
  if (provider === "heuristic") return new HeuristicCurationProvider();
  const embeddingConfig = documentOpenAIEmbeddingConfig(settings);
  const baseURL = settings?.documentCurationBaseUrl ?? embeddingConfig.baseURL;
  // A deployment-identity token only ever goes to the embedding resource it
  // was issued for; curation at another address needs its own key.
  const inherited =
    typeof embeddingConfig.apiKey === "function" && baseURL !== embeddingConfig.baseURL
      ? null
      : embeddingConfig.apiKey;
  return new OpenAICurationProvider({
    apiKey: settings?.documentCurationApiKey ?? inherited,
    baseURL,
    defaultHeaders: embeddingConfig.defaultHeaders,
    defaultQuery: embeddingConfig.defaultQuery,
    model: settings?.documentCurationModel ?? DEFAULT_DOCUMENT_CURATION_MODEL,
  });
}

export function documentOpenAIEmbeddingConfig(settings?: Settings): {
  apiKey?: DocumentModelCredential | null | undefined;
  baseURL?: string | undefined;
  defaultHeaders?: Record<string, string> | undefined;
  defaultQuery?: Record<string, string> | undefined;
} {
  if (!settings) return {};
  if (settings.documentEmbeddingAuth === "deployment_identity") {
    // An Azure OpenAI v1 resource, signed in to as the deployment's own
    // identity. Without that identity or the resource's base URL nothing is
    // sent, and no other key is tried.
    const identity = deploymentAzureEntraCredential(settings);
    const baseURL = settings.documentEmbeddingBaseUrl;
    return identity && baseURL
      ? { apiKey: sharedAzureEntraAccessTokenSource(identity), baseURL }
      : { apiKey: null };
  }
  if (settings.documentEmbeddingApiKey || settings.documentEmbeddingBaseUrl) {
    return {
      apiKey:
        settings.documentEmbeddingApiKey ?? settings.openaiApiKey ?? settings.azureOpenaiApiKey,
      baseURL:
        settings.documentEmbeddingBaseUrl ?? settings.openaiBaseUrl ?? settings.azureOpenaiBaseUrl,
    };
  }
  if (settings.openaiProvider === "azure") {
    const baseURL = settings.azureOpenaiBaseUrl ?? azureDeploymentBaseUrl(settings);
    // Only the chat key or static token signs an embedding request here. A
    // keyless chat sign-in (managed, workload or deployment identity) swaps in
    // an Entra token on the chat client alone, so it leaves embeddings without
    // a credential: nothing is sent until embeddings are configured.
    return {
      apiKey: settings.azureOpenaiApiKey ?? settings.azureOpenaiAdToken ?? null,
      baseURL,
      defaultQuery: azureOpenAIDefaultQuery(settings, baseURL),
      defaultHeaders:
        settings.azureOpenaiAdToken && !settings.azureOpenaiApiKey
          ? { Authorization: `Bearer ${settings.azureOpenaiAdToken}` }
          : undefined,
    };
  }
  return {
    apiKey: settings.openaiApiKey,
    baseURL: settings.openaiBaseUrl,
  };
}

function azureDeploymentBaseUrl(settings: Settings): string {
  const endpoint = settings.azureOpenaiEndpoint?.replace(/\/+$/, "");
  if (!endpoint || !settings.azureOpenaiDeployment) {
    throw new Error("Azure OpenAI endpoint/deployment settings are incomplete");
  }
  return `${endpoint}/openai/deployments/${settings.azureOpenaiDeployment}`;
}

function azureOpenAIDefaultQuery(
  settings: Pick<Settings, "azureOpenaiApiVersion">,
  baseURL: string,
): Record<string, string> | undefined {
  if (!settings.azureOpenaiApiVersion) return undefined;
  const normalized = baseURL.replace(/\/+$/, "").toLowerCase();
  if (normalized.endsWith("/openai/v1")) {
    return undefined;
  }
  return { "api-version": settings.azureOpenaiApiVersion };
}

export async function createDocumentBase(
  db: Database,
  input: CreateDocumentBaseRequest & { accountId: string; workspaceId: string },
): Promise<DocumentBase> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.documentBases)
        .values({
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          name: input.name.trim(),
          description: input.description?.trim() || null,
        })
        .returning();
      if (!row) throw new Error("Failed to create document base");
      return mapDocumentBase(row);
    },
  );
}

export async function listDocumentBases(
  db: Database,
  workspaceId: string,
): Promise<DocumentBase[]> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.documentBases)
      .where(eq(schema.documentBases.workspaceId, workspaceId))
      .orderBy(desc(schema.documentBases.createdAt));
    return rows.map(mapDocumentBase);
  });
}

/**
 * Return a bounded structural inventory without loading document records.
 * Document predicates are applied independently to every aggregate so private
 * counts and topic metadata remain scoped to the initiating grant subject.
 */
export async function getDocumentInventory(
  db: Database,
  workspaceId: string,
  input: DocumentInventoryInput,
): Promise<DocumentInventory> {
  const baseLimit = requireDocumentInventoryLimit(
    input.baseLimit,
    DOCUMENT_INVENTORY_MAX_BASE_LIMIT,
    "baseLimit",
  );
  const topicLimit = requireDocumentInventoryLimit(
    input.topicLimit,
    DOCUMENT_INVENTORY_MAX_TOPIC_LIMIT,
    "topicLimit",
  );
  const topicMaxChars = requireDocumentInventoryLimit(
    input.topicMaxChars,
    DOCUMENT_INVENTORY_MAX_TOPIC_CHARS,
    "topicMaxChars",
  );

  return await withDocumentRls(db, workspaceId, input.access, async (scopedDb) => {
    const [baseTotal] = await scopedDb
      .select({ count: sql<number>`count(*)::int` })
      .from(schema.documentBases)
      .where(eq(schema.documentBases.workspaceId, workspaceId));

    const baseJoin = and(
      eq(schema.documents.workspaceId, workspaceId),
      eq(schema.documents.baseId, schema.documentBases.id),
      ...documentAccessConditions(workspaceId, input.access),
    );
    const baseRows = await scopedDb
      .select({
        id: schema.documentBases.id,
        name: schema.documentBases.name,
        visibleDocumentCount: sql<number>`count(${schema.documents.id})::int`,
        queuedCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.status} = 'queued')::int`,
        indexingCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.status} = 'indexing')::int`,
        readyCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.status} = 'ready')::int`,
        failedCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.status} = 'failed')::int`,
        latestUpdatedAt: sql<Date | null>`max(${schema.documents.updatedAt})`,
      })
      .from(schema.documentBases)
      .leftJoin(schema.documents, baseJoin)
      .where(eq(schema.documentBases.workspaceId, workspaceId))
      .groupBy(schema.documentBases.id, schema.documentBases.name, schema.documentBases.createdAt)
      .orderBy(desc(schema.documentBases.createdAt), asc(schema.documentBases.id))
      .limit(baseLimit);

    const documentWhere = and(
      eq(schema.documents.workspaceId, workspaceId),
      ...documentAccessConditions(workspaceId, input.access),
    );
    const [summary] = await scopedDb
      .select({
        visibleDocumentCount: sql<number>`count(${schema.documents.id})::int`,
        queuedCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.status} = 'queued')::int`,
        indexingCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.status} = 'indexing')::int`,
        readyCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.status} = 'ready')::int`,
        failedCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.status} = 'failed')::int`,
        manualUploadCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.sourceKind} = 'manual_upload')::int`,
        meetingTranscriptCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.sourceKind} = 'meeting_transcript')::int`,
        repositoryCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.sourceKind} = 'repository')::int`,
        emailCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.sourceKind} = 'email')::int`,
        chatCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.sourceKind} = 'chat')::int`,
        documentCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.sourceKind} = 'document')::int`,
        webCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.sourceKind} = 'web')::int`,
        otherCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.sourceKind} = 'other')::int`,
        organizationAuthorityCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.authorityKind} = 'organization')::int`,
        workspaceAuthorityCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.authorityKind} = 'workspace')::int`,
        personalAuthorityCount: sql<number>`count(${schema.documents.id}) filter (where ${schema.documents.authorityKind} = 'personal')::int`,
        latestUpdatedAt: sql<Date | null>`max(${schema.documents.updatedAt})`,
      })
      .from(schema.documents)
      .where(documentWhere);

    const topicStringValue = sql<string>`topic.value #>> '{}'`;
    const topicNormalizedName = sql<string>`btrim(regexp_replace(normalize(${topicStringValue}, NFKC), '[[:space:]]+', ' ', 'g'))`;
    const topicName = sql<string>`left(${topicNormalizedName}, ${topicMaxChars})`;
    const topicDocumentCount = sql<number>`count(distinct ${schema.documents.id})::int`;
    const topicRows = await scopedDb
      .select({ name: topicName, documentCount: topicDocumentCount })
      .from(schema.documents)
      .innerJoin(
        sql`lateral jsonb_array_elements(${schema.documents.topics}) as topic(value)`,
        sql`true`,
      )
      .where(
        and(
          documentWhere,
          sql`jsonb_typeof(topic.value) = 'string'`,
          sql`nullif(${topicNormalizedName}, '') is not null`,
        ),
      )
      .groupBy(sql`1`)
      .orderBy(sql`2 desc`, sql`1 asc`)
      .limit(topicLimit + 1);

    const statusCounts = documentInventoryStatusCounts(summary ?? {});
    const topics = topicRows.slice(0, topicLimit).map((topic) => ({
      name: topic.name,
      documentCount: Number(topic.documentCount),
    }));
    return {
      baseCount: Number(baseTotal?.count ?? 0),
      bases: baseRows.map((base) => ({
        id: base.id,
        name: base.name,
        visibleDocumentCount: Number(base.visibleDocumentCount),
        statusCounts: documentInventoryStatusCounts(base),
        latestUpdatedAt: documentInventoryTimestamp(base.latestUpdatedAt),
      })),
      visibleDocumentCount: Number(summary?.visibleDocumentCount ?? 0),
      statusCounts,
      sourceKindCounts: {
        manual_upload: Number(summary?.manualUploadCount ?? 0),
        meeting_transcript: Number(summary?.meetingTranscriptCount ?? 0),
        repository: Number(summary?.repositoryCount ?? 0),
        email: Number(summary?.emailCount ?? 0),
        chat: Number(summary?.chatCount ?? 0),
        document: Number(summary?.documentCount ?? 0),
        web: Number(summary?.webCount ?? 0),
        other: Number(summary?.otherCount ?? 0),
      },
      authorityKindCounts: {
        organization: Number(summary?.organizationAuthorityCount ?? 0),
        workspace: Number(summary?.workspaceAuthorityCount ?? 0),
        personal: Number(summary?.personalAuthorityCount ?? 0),
      },
      latestUpdatedAt: documentInventoryTimestamp(summary?.latestUpdatedAt ?? null),
      topics,
      topicsTruncated: topicRows.length > topics.length,
    };
  });
}

function requireDocumentInventoryLimit(value: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer between 1 and ${max}`);
  }
  return value;
}

function documentInventoryStatusCounts(input: {
  queuedCount?: number | null | undefined;
  indexingCount?: number | null | undefined;
  readyCount?: number | null | undefined;
  failedCount?: number | null | undefined;
}): DocumentInventoryStatusCounts {
  return {
    queued: Number(input.queuedCount ?? 0),
    indexing: Number(input.indexingCount ?? 0),
    ready: Number(input.readyCount ?? 0),
    failed: Number(input.failedCount ?? 0),
  };
}

function documentInventoryTimestamp(value: Date | string | null): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

export async function getDocumentBase(
  db: Database,
  workspaceId: string,
  baseId: string,
): Promise<DocumentBase | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.documentBases)
      .where(
        and(eq(schema.documentBases.workspaceId, workspaceId), eq(schema.documentBases.id, baseId)),
      )
      .limit(1);
    return row ? mapDocumentBase(row) : null;
  });
}

/**
 * Find-or-create the workspace's internal Default collection — where ordinary
 * uploads can start and knowledge drops land before configured curation files
 * them elsewhere. Matched by name (case-insensitive) so a user-created
 * "Default" is adopted rather than duplicated.
 */
export async function ensureDefaultBase(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<DocumentBase> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) =>
      await scopedDb.transaction(async (tx) => {
        const defaultName = sql`lower(btrim(${schema.documentBases.name})) = ${DEFAULT_BASE_NAME.toLowerCase()}`;
        const [existing] = await tx
          .select()
          .from(schema.documentBases)
          .where(and(eq(schema.documentBases.workspaceId, input.workspaceId), defaultName))
          .limit(1);
        if (existing) return mapDocumentBase(existing);

        // The partial unique index is the serialization point for concurrent
        // first uploads. A losing insert re-reads the winner instead of
        // surfacing a duplicate-base error.
        const [inserted] = await tx
          .insert(schema.documentBases)
          .values({
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            name: DEFAULT_BASE_NAME,
            description: DEFAULT_BASE_DESCRIPTION,
          })
          .onConflictDoNothing()
          .returning();
        if (inserted) return mapDocumentBase(inserted);

        const [raced] = await tx
          .select()
          .from(schema.documentBases)
          .where(and(eq(schema.documentBases.workspaceId, input.workspaceId), defaultName))
          .limit(1);
        if (raced) return mapDocumentBase(raced);
        throw new Error("Failed to create Default document base");
      }),
  );
}

/**
 * List a workspace's optional document collections after restoring the
 * internal Default collection when it is missing. Keeping the ensure and list
 * in the service layer gives every caller the same migration-free recovery
 * behavior after an old writer, manual repair, or future collection-management
 * path renames or removes Default.
 */
export async function listDocumentBasesEnsuringDefault(
  db: Database,
  input: { accountId: string; workspaceId: string },
): Promise<DocumentBase[]> {
  await ensureDefaultBase(db, input);
  return await listDocumentBases(db, input.workspaceId);
}

export async function runDocumentDefaultCollectionBackfill(
  db: Database,
  input: RunDocumentDefaultCollectionBackfillInput,
) {
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    { viewerSubjectId: input.actorSubjectId },
    async (scopedDb) => {
      const command = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        actorSubjectId: input.actorSubjectId,
        runId: input.runId,
        operationId: input.operationId,
        batchSize: input.batchSize,
        accountAdminAuthorization: input.accountAdminAuthorization,
      };
      const rows = (await scopedDb.execute(sql`
        SELECT run_document_default_collection_backfill(
          ${JSON.stringify(command)}::jsonb
        ) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const row = rows[0];
      if (!row) throw new Error("Document Default collection backfill returned no result");
      return DocumentDefaultCollectionBackfill.parse(row.result);
    },
  );
}

export async function listDocumentDefaultCollectionBackfillRuns(
  db: Database,
  input: DocumentMigrationAuditInput,
) {
  const limit = validateDocumentMigrationAuditLimit(input.limit);
  const cursor = input.cursor
    ? decodeDocumentMigrationAuditCursor(input.cursor, ["backfill-runs", input.accountId], true)
    : null;
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    { viewerSubjectId: input.actorSubjectId },
    async (scopedDb) => {
      const command = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        actorSubjectId: input.actorSubjectId,
        accountAdminAuthorization: input.accountAdminAuthorization,
        limit: limit + 1,
        beforeStartedAt: cursor?.timestamp ?? null,
        beforeRunId: cursor?.id ?? null,
      };
      const rows = (await scopedDb.execute(sql`
        SELECT list_document_default_collection_backfill_runs(
          ${JSON.stringify(command)}::jsonb
        ) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const parsed = rows.map((row) => DocumentDefaultCollectionBackfillRunAudit.parse(row.result));
      const hasMore = parsed.length > limit;
      const runs = parsed.slice(0, limit);
      const tail = hasMore ? runs.at(-1) : null;
      return ListDocumentDefaultCollectionBackfillRunsResponse.parse({
        runs,
        hasMore,
        nextCursor: tail
          ? encodeDocumentMigrationAuditCursor(["backfill-runs", input.accountId], {
              timestamp: tail.startedAt,
              id: tail.runId,
            })
          : null,
      });
    },
  );
}

export async function getDocumentDefaultCollectionBackfillAudit(
  db: Database,
  input: DocumentMigrationAuditInput & {
    runId: string;
    operationCursor?: string | undefined;
    receiptCursor?: string | undefined;
  },
) {
  const limit = validateDocumentMigrationAuditLimit(input.limit);
  const operationCursor = input.operationCursor
    ? decodeDocumentMigrationAuditCursor(
        input.operationCursor,
        ["backfill-operations", input.accountId, input.runId],
        true,
      )
    : null;
  const receiptCursor = input.receiptCursor
    ? decodeDocumentMigrationAuditCursor(
        input.receiptCursor,
        ["backfill-receipts", input.accountId, input.runId],
        false,
      )
    : null;
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    { viewerSubjectId: input.actorSubjectId },
    async (scopedDb) => {
      const command = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        actorSubjectId: input.actorSubjectId,
        accountAdminAuthorization: input.accountAdminAuthorization,
        runId: input.runId,
        limit,
        operationBeforeCreatedAt: operationCursor?.timestamp ?? null,
        operationBeforeId: operationCursor?.id ?? null,
        receiptAfterWorkspaceId: receiptCursor?.id ?? null,
      };
      const rows = (await scopedDb.execute(sql`
        SELECT get_document_default_collection_backfill_audit(
          ${JSON.stringify(command)}::jsonb
        ) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const raw = rows[0]?.result;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("document Default collection backfill audit returned no result");
      }
      const value = raw as Record<string, unknown>;
      const run = DocumentDefaultCollectionBackfillRunAudit.parse(value.run);
      const operations = Array.isArray(value.operations)
        ? value.operations.map((operation) =>
            DocumentDefaultCollectionBackfillOperationAudit.parse(operation),
          )
        : [];
      const receipts = Array.isArray(value.receipts)
        ? value.receipts.map((receipt) =>
            DocumentDefaultCollectionBackfillReceiptAudit.parse(receipt),
          )
        : [];
      const operationsHasMore = operations.length > limit;
      const receiptsHasMore = receipts.length > limit;
      const operationPage = operations.slice(0, limit);
      const receiptPage = receipts.slice(0, limit);
      const operationTail = operationsHasMore ? operationPage.at(-1) : null;
      const receiptTail = receiptsHasMore ? receiptPage.at(-1) : null;
      return DocumentDefaultCollectionBackfillAudit.parse({
        run,
        operations: operationPage,
        receipts: receiptPage,
        operationsHasMore,
        operationsNextCursor: operationTail
          ? encodeDocumentMigrationAuditCursor(
              ["backfill-operations", input.accountId, input.runId],
              {
                timestamp: operationTail.createdAt,
                id: operationTail.operationId,
              },
            )
          : null,
        receiptsHasMore,
        receiptsNextCursor: receiptTail
          ? encodeDocumentMigrationAuditCursor(
              ["backfill-receipts", input.accountId, input.runId],
              { timestamp: null, id: receiptTail.workspaceId },
            )
          : null,
      });
    },
  );
}

export async function listOrganizationDocumentAuthorityReclassifications(
  db: Database,
  input: DocumentMigrationAuditInput,
) {
  const limit = validateDocumentMigrationAuditLimit(input.limit);
  const cursor = input.cursor
    ? decodeDocumentMigrationAuditCursor(
        input.cursor,
        ["organization-reclassifications", input.accountId],
        true,
      )
    : null;
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    { viewerSubjectId: input.actorSubjectId },
    async (scopedDb) => {
      const command = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        actorSubjectId: input.actorSubjectId,
        accountAdminAuthorization: input.accountAdminAuthorization,
        limit: limit + 1,
        beforeCreatedAt: cursor?.timestamp ?? null,
        beforeOperationId: cursor?.id ?? null,
      };
      const rows = (await scopedDb.execute(sql`
        SELECT list_organization_document_authority_reclassifications(
          ${JSON.stringify(command)}::jsonb
        ) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const parsed = rows.map((row) =>
        OrganizationDocumentAuthorityReclassification.parse(row.result),
      );
      const hasMore = parsed.length > limit;
      const receipts = parsed.slice(0, limit);
      const tail = hasMore ? receipts.at(-1) : null;
      return ListOrganizationDocumentAuthorityReclassificationsResponse.parse({
        receipts,
        hasMore,
        nextCursor: tail
          ? encodeDocumentMigrationAuditCursor(
              ["organization-reclassifications", input.accountId],
              { timestamp: tail.createdAt, id: tail.operationId },
            )
          : null,
      });
    },
  );
}

function validateDocumentMigrationAuditLimit(value: number | undefined): number {
  const limit = value ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("document migration audit limit must be between 1 and 100");
  }
  return limit;
}

type DocumentMigrationAuditCursor = { timestamp: string | null; id: string };

function documentMigrationAuditCursorScope(parts: string[]): string {
  return createHash("sha256")
    .update(JSON.stringify(["document-migration-audit", 1, ...parts]), "utf8")
    .digest("hex")
    .slice(0, 32);
}

function encodeDocumentMigrationAuditCursor(
  parts: string[],
  cursor: DocumentMigrationAuditCursor,
): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      s: documentMigrationAuditCursorScope(parts),
      t: cursor.timestamp,
      i: cursor.id,
    }),
    "utf8",
  ).toString("base64url");
}

function decodeDocumentMigrationAuditCursor(
  value: string,
  parts: string[],
  requireTimestamp: boolean,
): DocumentMigrationAuditCursor {
  try {
    if (!value || value.length > 1_024) throw new Error("cursor length");
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error("cursor encoding");
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (
      Object.keys(parsed).sort().join(",") !== "i,s,t,v" ||
      parsed.v !== 1 ||
      parsed.s !== documentMigrationAuditCursorScope(parts) ||
      typeof parsed.i !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(
        parsed.i,
      ) ||
      (requireTimestamp
        ? typeof parsed.t !== "string" || !Number.isFinite(new Date(parsed.t).getTime())
        : parsed.t !== null)
    ) {
      throw new Error("cursor payload");
    }
    return {
      timestamp: typeof parsed.t === "string" ? parsed.t : null,
      id: parsed.i,
    };
  } catch (error) {
    throw new Error("invalid document migration audit cursor", {
      cause: error,
    });
  }
}

export async function reclassifyDocumentAuthority(
  db: Database,
  input: ReclassifyDocumentAuthorityInput,
) {
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    { viewerSubjectId: input.actorSubjectId },
    async (scopedDb) => {
      const command = {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        documentId: input.documentId,
        operationId: input.operationId,
        actorSubjectId: input.actorSubjectId,
        expectedAuthority: input.expectedAuthority,
        targetAuthorityKind: input.targetAuthorityKind,
        accountAdminAuthorization: input.accountAdminAuthorization,
      };
      const rows = (await scopedDb.execute(sql`
        SELECT reclassify_document_authority(${JSON.stringify(command)}::jsonb) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const row = rows[0];
      if (!row) throw new Error("Document authority reclassification returned no result");
      return DocumentAuthorityReclassification.parse(row.result);
    },
  );
}

export async function listDocumentAuthorityReclassifications(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    documentId: string;
    actorSubjectId: string;
    limit?: number | undefined;
    cursor?: string | undefined;
  },
) {
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("document authority receipt limit must be between 1 and 100");
  }
  const cursor = input.cursor
    ? decodeDocumentAuthorityReclassificationCursor(input.cursor, input)
    : null;
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    { viewerSubjectId: input.actorSubjectId },
    async (scopedDb) => {
      const rows = (await scopedDb.execute(sql`
        SELECT list_document_authority_reclassifications(
          ${input.accountId}::uuid,
          ${input.workspaceId}::uuid,
          ${input.actorSubjectId},
          ${input.documentId}::uuid,
          ${limit + 1}::integer,
          ${cursor?.createdAt ?? null}::timestamptz,
          ${cursor?.operationId ?? null}::uuid
        ) AS result
      `)) as unknown as Array<{ result: unknown }>;
      const parsed = rows.map((row) => DocumentAuthorityReclassification.parse(row.result));
      const hasMore = parsed.length > limit;
      const receipts = parsed.slice(0, limit);
      const tail = hasMore ? receipts.at(-1) : null;
      return ListDocumentAuthorityReclassificationsResponse.parse({
        receipts,
        hasMore,
        nextCursor: tail
          ? encodeDocumentAuthorityReclassificationCursor(input, {
              createdAt: tail.createdAt,
              operationId: tail.operationId,
            })
          : null,
      });
    },
  );
}

type DocumentAuthorityReclassificationCursor = {
  createdAt: string;
  operationId: string;
};

function documentAuthorityReclassificationCursorScope(input: {
  accountId: string;
  workspaceId: string;
  documentId: string;
  actorSubjectId: string;
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        "document_authority_reclassification_cursor",
        1,
        input.accountId,
        input.workspaceId,
        input.documentId,
        input.actorSubjectId,
      ]),
      "utf8",
    )
    .digest("hex")
    .slice(0, 32);
}

function encodeDocumentAuthorityReclassificationCursor(
  scope: Parameters<typeof documentAuthorityReclassificationCursorScope>[0],
  cursor: DocumentAuthorityReclassificationCursor,
): string {
  return Buffer.from(
    JSON.stringify({
      v: 1,
      s: documentAuthorityReclassificationCursorScope(scope),
      t: cursor.createdAt,
      i: cursor.operationId,
    }),
    "utf8",
  ).toString("base64url");
}

function decodeDocumentAuthorityReclassificationCursor(
  value: string,
  scope: Parameters<typeof documentAuthorityReclassificationCursorScope>[0],
): DocumentAuthorityReclassificationCursor {
  try {
    if (!value || value.length > 1_024) throw new Error("cursor length");
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error("cursor encoding");
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (
      Object.keys(parsed).sort().join(",") !== "i,s,t,v" ||
      parsed.v !== 1 ||
      parsed.s !== documentAuthorityReclassificationCursorScope(scope) ||
      typeof parsed.t !== "string" ||
      !Number.isFinite(new Date(parsed.t).getTime()) ||
      typeof parsed.i !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(parsed.i)
    ) {
      throw new Error("cursor payload");
    }
    return { createdAt: parsed.t, operationId: parsed.i };
  } catch (error) {
    throw new Error("invalid document authority receipt cursor", {
      cause: error,
    });
  }
}

export async function addDocumentToBase(
  db: Database,
  input: AddDocumentRequest & {
    accountId: string;
    workspaceId: string;
    baseId: string;
    createdBy?: string | null | undefined;
    initiatingSubjectId?: string | null | undefined;
    organizationAuthorityGranted?: boolean | undefined;
    curationStatus?: DocumentCurationStatus | undefined;
    access?: DocumentAccessFilter | undefined;
  },
): Promise<Document> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const viewerSubjectId = cleanString(input.access?.viewerSubjectId ?? null);
      const authority = resolveDocumentAuthority({
        kind: input.authorityKind,
        legacyVisibility: input.visibility,
        workspaceId: input.workspaceId,
        initiatingSubjectId: input.initiatingSubjectId,
      });
      if (authority.kind === "organization" && input.organizationAuthorityGranted !== true) {
        throw new Error("organization document writes require exact account authority");
      }
      if (
        authority.kind === "personal" &&
        (viewerSubjectId !== authority.subjectId ||
          cleanString(input.createdBy ?? null) !== authority.subjectId)
      ) {
        throw new Error("personal document writes require the exact initiating subject");
      }
      if (viewerSubjectId) await setSubjectRlsContext(scopedDb, viewerSubjectId);
      const base = await getDocumentBase(scopedDb, input.workspaceId, input.baseId);
      if (!base) throw new Error(`Document base not found: ${input.baseId}`);
      const initiatingSubjectId = cleanString(input.initiatingSubjectId ?? null);
      const createdBy = cleanString(input.createdBy ?? null);
      if (initiatingSubjectId && createdBy && initiatingSubjectId !== createdBy) {
        throw new Error("document file authority must match the exact initiating subject");
      }
      const fileAuthoritySubjectId = initiatingSubjectId ?? createdBy ?? null;
      const file = await requireReadyFile(scopedDb, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        subjectId: fileAuthoritySubjectId,
        fileId: input.fileId,
      });
      const now = new Date();
      const [existing] = await scopedDb
        .select()
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.workspaceId, input.workspaceId),
            eq(schema.documents.baseId, input.baseId),
            eq(schema.documents.fileId, input.fileId),
          ),
        )
        .limit(1);
      if (existing) {
        if (!documentMatchesAccess(existing, input.workspaceId, input.access)) {
          throw new Error(`Document not found: ${existing.id}`);
        }
        assertOrganizationDocumentAuthority(
          existing.authorityKind,
          input.organizationAuthorityGranted,
        );
        // Idempotent re-add: refresh caller-supplied source metadata on the
        // existing row instead of silently discarding it (aclTags especially —
        // a re-add that tightens tags must not be a no-op). Access policy is
        // deliberately inherited: re-adding a known file is not an implicit
        // visibility/agent-policy update that another manager can exploit.
        const [updated] = await scopedDb
          .update(schema.documents)
          .set({
            title: cleanString(input.title) ?? cleanString(input.sourceTitle) ?? existing.title,
            ...(input.sourceKind !== undefined ? { sourceKind: input.sourceKind } : {}),
            sourceUri: cleanString(input.sourceUri) ?? existing.sourceUri,
            sourceExternalId: cleanString(input.sourceExternalId) ?? existing.sourceExternalId,
            sourceTitle: cleanString(input.sourceTitle) ?? existing.sourceTitle,
            sourceAuthor: cleanString(input.sourceAuthor) ?? existing.sourceAuthor,
            sourceCreatedAt: parseOptionalDate(input.sourceCreatedAt) ?? existing.sourceCreatedAt,
            sourceUpdatedAt: parseOptionalDate(input.sourceUpdatedAt) ?? existing.sourceUpdatedAt,
            sourceVersion: cleanString(input.sourceVersion) ?? existing.sourceVersion,
            ...(input.aclTags !== undefined ? { aclTags: cleanStringArray(input.aclTags) } : {}),
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.documents.workspaceId, input.workspaceId),
              eq(schema.documents.id, existing.id),
              ...documentAccessConditions(input.workspaceId, input.access),
            ),
          )
          .returning();
        return mapDocument(updated ?? existing);
      }
      const documentId = randomUUID();
      const row = await scopedDb.transaction(async (tx) => {
        const userAuthority =
          authority.kind === "personal"
            ? await createPersonalDocumentAuthority(tx, {
                accountId: input.accountId,
                workspaceId: input.workspaceId,
                subjectId: authority.subjectId!,
                documentId,
              })
            : null;
        const [inserted] = await tx
          .insert(schema.documents)
          .values({
            id: documentId,
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            baseId: input.baseId,
            fileId: input.fileId,
            status: "queued",
            title: cleanString(input.title) ?? cleanString(input.sourceTitle) ?? file.filename,
            parser: DEFAULT_DOCUMENT_PARSER,
            sourceKind: input.sourceKind ?? "manual_upload",
            sourceUri: cleanString(input.sourceUri) ?? null,
            sourceExternalId: cleanString(input.sourceExternalId) ?? null,
            sourceTitle: cleanString(input.sourceTitle) ?? null,
            sourceAuthor: cleanString(input.sourceAuthor) ?? null,
            sourceCreatedAt: parseOptionalDate(input.sourceCreatedAt),
            sourceUpdatedAt: parseOptionalDate(input.sourceUpdatedAt),
            sourceVersion: cleanString(input.sourceVersion) ?? null,
            aclTags: cleanStringArray(input.aclTags),
            authorityKind: authority.kind,
            authorityWorkspaceId: userAuthority ? null : authority.workspaceId,
            authoritySubjectId: authority.subjectId,
            authorityId: userAuthority?.authorityId ?? null,
            ownerOrganizationMembershipId: userAuthority?.ownerOrganizationMembershipId ?? null,
            originWorkspaceId: input.workspaceId,
            visibility: authority.kind === "personal" ? "private" : "workspace",
            agentAccess: input.agentAccess ?? true,
            createdBy: fileAuthoritySubjectId,
            billingAttribution: currentCreditDebitAttribution(),
            curationStatus: input.curationStatus ?? "none",
            updatedAt: now,
          })
          .returning();
        return inserted;
      });
      if (!row) throw new Error("Failed to create document");
      return mapDocument(row);
    },
  );
}

/**
 * Move a document and its indexed chunks to another base. With no explicit
 * target, applies the stored curation suggestion. A 'suggested' or 'pending'
 * document that gets moved counts as filed.
 */
export async function moveDocumentToBase(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    documentId: string;
    targetBaseId?: string | null | undefined;
    organizationAuthorityGranted?: boolean | undefined;
    access?: DocumentAccessFilter | undefined;
  },
): Promise<Document> {
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const viewerSubjectId = cleanString(input.access?.viewerSubjectId ?? null);
      if (viewerSubjectId) await setSubjectRlsContext(scopedDb, viewerSubjectId);
      const [row] = await scopedDb
        .select()
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.accountId, input.accountId),
            eq(schema.documents.id, input.documentId),
            ...documentAccessConditions(input.workspaceId, input.access),
          ),
        )
        .limit(1);
      if (!row) throw new Error(`Document not found: ${input.documentId}`);
      assertOrganizationDocumentAuthority(row.authorityKind, input.organizationAuthorityGranted);
      const suggestion = (row.curation as { suggestedBaseId?: string | null } | null)
        ?.suggestedBaseId;
      const targetBaseId = input.targetBaseId ?? suggestion;
      if (!targetBaseId) {
        throw new Error("document has no suggested base; pass targetBaseId");
      }
      if (targetBaseId === row.baseId) return mapDocument(row);
      // A portable personal Document retains its immutable ingestion workspace
      // as provenance and physical storage. Management may be authorized from
      // another same-organization workspace, but filing still targets a base
      // in that origin workspace rather than silently copying authority/data.
      const base = await getDocumentBase(scopedDb, row.workspaceId, targetBaseId);
      if (!base) throw new Error(`Document base not found: ${targetBaseId}`);
      const [conflict] = await scopedDb
        .select({ id: schema.documents.id })
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.workspaceId, row.workspaceId),
            eq(schema.documents.baseId, targetBaseId),
            eq(schema.documents.fileId, row.fileId),
          ),
        )
        .limit(1);
      if (conflict) {
        throw new Error("a document for this file already exists in the target base");
      }
      const now = new Date();
      const moved = await scopedDb.transaction(async (tx) => {
        const [updated] = await tx
          .update(schema.documents)
          .set({
            baseId: targetBaseId,
            ...(row.curationStatus === "suggested" || row.curationStatus === "pending"
              ? { curationStatus: "auto_filed" }
              : {}),
            updatedAt: now,
          })
          .where(
            and(
              eq(schema.documents.workspaceId, row.workspaceId),
              eq(schema.documents.id, input.documentId),
              ...documentAccessConditions(input.workspaceId, input.access),
            ),
          )
          .returning();
        if (updated) {
          await tx
            .update(schema.documentChunks)
            .set({ baseId: targetBaseId })
            .where(
              and(
                eq(schema.documentChunks.workspaceId, row.workspaceId),
                eq(schema.documentChunks.documentId, input.documentId),
              ),
            );
        }
        return updated;
      });
      if (!moved) throw new Error(`Document not found: ${input.documentId}`);
      return mapDocument(moved);
    },
  );
}

export async function deleteDocumentFromBase(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    baseId: string;
    documentId: string;
    organizationAuthorityGranted?: boolean | undefined;
    access?: DocumentAccessFilter | undefined;
  },
): Promise<void> {
  await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const viewerSubjectId = cleanString(input.access?.viewerSubjectId ?? null);
      if (viewerSubjectId) await setSubjectRlsContext(scopedDb, viewerSubjectId);
      const [document] = await scopedDb
        .select()
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.accountId, input.accountId),
            eq(schema.documents.id, input.documentId),
            ...documentAccessConditions(input.workspaceId, input.access),
          ),
        )
        .limit(1);
      if (!document) {
        throw new Error(`Document not found: ${input.documentId}`);
      }
      assertOrganizationDocumentAuthority(
        document.authorityKind,
        input.organizationAuthorityGranted,
      );
      if (document.baseId !== input.baseId) {
        throw new Error(`Document not found: ${input.documentId}`);
      }
      await scopedDb
        .delete(schema.documents)
        .where(
          and(
            eq(schema.documents.accountId, input.accountId),
            eq(schema.documents.id, input.documentId),
            ...documentAccessConditions(input.workspaceId, input.access),
          ),
        );
    },
  );
}

export async function listDocuments(
  db: Database,
  workspaceId: string,
  baseId: string,
  access?: DocumentAccessFilter,
): Promise<Document[]> {
  return await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.documents)
      .where(
        and(
          eq(schema.documents.workspaceId, workspaceId),
          eq(schema.documents.baseId, baseId),
          ...documentAccessConditions(workspaceId, access),
        ),
      )
      .orderBy(asc(schema.documents.createdAt));
    return rows.map(mapDocument);
  });
}

/**
 * List Documents the human can discover and manage from the requested
 * workspace. Organization Documents are account-wide, workspace Documents are
 * local, activated organization-user Documents are portable across the owner's
 * same-organization workspaces, and legacy personal rows remain anchored to
 * their ingestion workspace through documentAccessConditions.
 */
export async function listAccessibleDocuments(
  db: Database,
  workspaceId: string,
  access: DocumentAccessFilter,
): Promise<Document[]> {
  return await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    const rows = await scopedDb
      .select()
      .from(schema.documents)
      .where(and(...documentAccessConditions(workspaceId, access)))
      .orderBy(desc(schema.documents.updatedAt), asc(schema.documents.createdAt));
    return rows.map(mapDocument);
  });
}

/**
 * List newly ready documents in the same effective scope used by agent
 * retrieval. The opaque checkpoint is bound to the account, requesting
 * workspace, and immutable initiating subject, so it cannot be reused across
 * scheduled-task authority boundaries.
 */
export async function listEffectiveIndexedDocuments(
  db: Database,
  input: ListEffectiveIndexedDocumentsInput,
): Promise<ListIndexedDocumentsResponse> {
  const initiatingSubjectId = canonicalEffectiveDocumentSubject(input.initiatingSubjectId);
  const limit = input.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new Error("indexed document list limit must be between 1 and 100");
  }
  const afterSequence = input.checkpoint
    ? decodeDocumentIndexCheckpoint(input.checkpoint, {
        accountId: input.accountId,
        workspaceId: input.workspaceId,
        initiatingSubjectId,
      })
    : 0n;
  const access = await resolveEffectiveDocumentAccess(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    initiatingSubjectId,
    surface: "agent",
    agentAuthority: input.agentAuthority,
  });
  const rows = await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    access,
    async (scopedDb) =>
      await scopedDb
        .select()
        .from(schema.documents)
        .where(
          and(
            eq(schema.documents.accountId, input.accountId),
            eq(schema.documents.status, "ready"),
            isNotNull(schema.documents.indexSequence),
            gt(schema.documents.indexSequence, afterSequence),
            ...documentAccessConditions(input.workspaceId, access),
          ),
        )
        .orderBy(asc(schema.documents.indexSequence))
        .limit(limit + 1),
  );
  const hasMore = rows.length > limit;
  const pageRows = rows.slice(0, limit);
  const nextSequence = pageRows.at(-1)?.indexSequence ?? afterSequence;
  if (nextSequence === null) {
    throw new Error("ready document is missing its index sequence");
  }
  return {
    documents: pageRows.map(mapIndexedDocumentSummary),
    nextCheckpoint: encodeDocumentIndexCheckpoint({
      accountId: input.accountId,
      workspaceId: input.workspaceId,
      initiatingSubjectId,
      sequence: nextSequence,
    }),
    hasMore,
  };
}

export function encodeDocumentIndexCheckpoint(input: {
  accountId: string;
  workspaceId: string;
  initiatingSubjectId: string;
  sequence: bigint;
}): string {
  if (input.sequence < 0n) throw new Error("document index checkpoint sequence is invalid");
  return Buffer.from(
    JSON.stringify({
      v: 1,
      s: documentIndexCheckpointScope(input),
      q: input.sequence.toString(),
    }),
    "utf8",
  ).toString("base64url");
}

export function decodeDocumentIndexCheckpoint(
  value: string,
  scope: {
    accountId: string;
    workspaceId: string;
    initiatingSubjectId: string;
  },
): bigint {
  try {
    if (!value || value.length > DOCUMENT_INDEX_CHECKPOINT_MAX_CHARS) {
      throw new Error("checkpoint length");
    }
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error("checkpoint encoding");
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    if (
      Object.keys(parsed).sort().join(",") !== "q,s,v" ||
      parsed.v !== 1 ||
      typeof parsed.s !== "string" ||
      typeof parsed.q !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(parsed.q)
    ) {
      throw new Error("checkpoint payload");
    }
    if (parsed.s !== documentIndexCheckpointScope(scope)) {
      throw new Error("document index checkpoint belongs to a different workspace or subject");
    }
    return BigInt(parsed.q);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "document index checkpoint belongs to a different workspace or subject"
    ) {
      throw error;
    }
    throw new Error("invalid document index checkpoint", { cause: error });
  }
}

function documentIndexCheckpointScope(input: {
  accountId: string;
  workspaceId: string;
  initiatingSubjectId: string;
}): string {
  return createHash("sha256")
    .update("opengeni:document-index-checkpoint:v1\0")
    .update(input.accountId)
    .update("\0")
    .update(input.workspaceId)
    .update("\0")
    .update(canonicalEffectiveDocumentSubject(input.initiatingSubjectId))
    .digest("hex");
}

function canonicalEffectiveDocumentSubject(value: string): string {
  const subjectId = cleanString(value);
  if (!subjectId || subjectId !== value) {
    throw new Error("effective document retrieval requires an initiating subject");
  }
  if (new TextEncoder().encode(subjectId).byteLength > DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES) {
    throw new Error(
      `effective document initiating subject exceeds ${DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES} UTF-8 bytes`,
    );
  }
  return subjectId;
}

export async function getDocument(
  db: Database,
  workspaceId: string,
  documentId: string,
  access?: DocumentAccessFilter,
): Promise<Document | null> {
  return await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.documents)
      .where(
        and(eq(schema.documents.id, documentId), ...documentAccessConditions(workspaceId, access)),
      )
      .limit(1);
    return row ? mapDocument(row) : null;
  });
}

/**
 * Resolve the immutable source file through Document authority in the requested
 * workspace. The file remains physically owned by its ingestion workspace;
 * callers never gain generic access to that workspace's file inventory.
 */
export async function getDocumentOriginalFile(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    documentId: string;
    access: DocumentAccessFilter;
  },
): Promise<FileAsset | null> {
  const subjectId = cleanString(input.access.viewerSubjectId ?? null);
  if (!subjectId || input.access.agentOnly) return null;
  return await resolveDocumentOriginalFileForSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId,
    documentId: input.documentId,
  });
}

/**
 * Internal ingestion-only read used after the worker has independently resolved
 * and fenced the immutable document authority tuple. It deliberately does not
 * apply provider retrieval authorization because a new Drive document must be
 * indexed before its first ACL evidence can be attached. User, API, MCP, and
 * agent reads must use getDocument/effective retrieval instead.
 */
export async function getDocumentForIndexing(
  db: Database,
  workspaceId: string,
  documentId: string,
): Promise<Document | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.documents)
      .where(
        and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
      )
      .limit(1);
    return row ? mapDocument(row) : null;
  });
}

export async function queueDocumentForReindex(
  db: Database,
  workspaceId: string,
  documentId: string,
  access?: DocumentAccessFilter,
  organizationAuthorityGranted?: boolean,
): Promise<Document> {
  return await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    const [document] = await scopedDb
      .select()
      .from(schema.documents)
      .where(
        and(eq(schema.documents.id, documentId), ...documentAccessConditions(workspaceId, access)),
      )
      .limit(1);
    if (!document) throw new Error(`Document not found: ${documentId}`);
    assertOrganizationDocumentAuthority(document.authorityKind, organizationAuthorityGranted);
    const [row] = await scopedDb
      .update(schema.documents)
      .set({
        status: "queued",
        error: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(schema.documents.id, documentId), ...documentAccessConditions(workspaceId, access)),
      )
      .returning();
    if (!row) throw new Error(`Document not found: ${documentId}`);
    return mapDocument(row);
  });
}

function assertOrganizationDocumentAuthority(
  authorityKind: string,
  organizationAuthorityGranted: boolean | undefined,
): void {
  if (authorityKind === "organization" && organizationAuthorityGranted !== true) {
    throw new Error("organization document mutations require exact account authority");
  }
}

export async function indexDocumentNow(
  db: Database,
  objectStorage: ObjectStorage,
  workspaceId: string,
  documentId: string,
  services: DocumentServices = createDocumentServices(),
  access?: DocumentAccessFilter,
): Promise<Document> {
  const [loadedDocument] = await withDocumentRls(
    db,
    workspaceId,
    access,
    async (scopedDb) =>
      await scopedDb
        .select()
        .from(schema.documents)
        .where(
          and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
        )
        .limit(1),
  );
  if (!loadedDocument) throw new Error(`Document not found: ${documentId}`);
  const document: DocumentRow = loadedDocument;
  await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
    await scopedDb
      .update(schema.documents)
      .set({
        status: "indexing",
        parser: services.parser.name,
        error: null,
        updatedAt: new Date(),
      })
      .where(
        and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
      );
  });
  try {
    const identity = {
      accountId: document.accountId,
      workspaceId,
      documentId,
      fileId: document.fileId,
    };
    const preparation = await claimKnowledgeDocumentPreparation(db, identity);
    let chunkCount = 0;
    if (preparation.status === "prepare") {
      const file = preparation.file;
      const object = await retryWhileMissing(() => objectStorage.getObjectBytes(file.objectKey));
      if (!object) throw new Error("document source object is missing");
      const bytes = object.bytes;
      if (bytes.length !== file.sizeBytes) throw new Error("document source size changed");
      const sourceVersion = createHash("sha256").update(bytes).digest("hex");
      if (file.sha256 && file.sha256 !== sourceVersion)
        throw new Error("document source hash changed");
      const parsed = await services.parser.parse(bytes, file);
      // Preparation copies source text. Findings and grouping use ordinary agents
      // and the same task policy as every other Knowledge write. Embeddings are
      // produced by the restartable canonical projection worker, not this adapter.
      await completeKnowledgeDocumentPreparation(db, {
        ...identity,
        leaseId: preparation.leaseId,
        title: document.title,
        content: parsed.text,
        sourceVersion,
      });
      for (const _chunk of knowledgeIndexChunks({ title: document.title, content: parsed.text }))
        chunkCount++;
    }
    await withDocumentRls(db, workspaceId, access, async (scopedDb) => {
      await scopedDb
        .update(schema.documents)
        .set({
          status: "ready",
          parser: services.parser.name,
          chunkCount,
          error: null,
          ...(document.curationStatus === "pending" ? { curationStatus: "none" as const } : {}),
          updatedAt: new Date(),
        })
        .where(
          and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
        );
    });
  } catch (error) {
    const [failed] = await withDocumentRls(
      db,
      workspaceId,
      access,
      async (scopedDb) =>
        await scopedDb
          .update(schema.documents)
          .set({
            status: "failed",
            error: errorMessage(error),
            updatedAt: new Date(),
          })
          .where(
            and(eq(schema.documents.workspaceId, workspaceId), eq(schema.documents.id, documentId)),
          )
          .returning(),
    );
    if (!failed) throw error;
    return mapDocument(failed);
  }
  // Internal indexing must be able to return a private document to the caller
  // that created/queued it. Public reads remain fail-closed when no subject is
  // supplied; the creator subject is the document's frozen access principal.
  const updated = await getDocumentForIndexing(db, workspaceId, documentId);
  if (!updated) throw new Error(`Document disappeared after indexing: ${documentId}`);
  return updated;
}

type DocumentRow = typeof schema.documents.$inferSelect;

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

async function searchDocumentCandidates(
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

type KnowledgeBrowseEntry = {
  record: KnowledgeRecord;
  cursorAfter: string;
};

/**
 * Bound a browse page without skipping records. Tail records omitted for the
 * response budget remain behind the returned cursor. If one complete record is
 * itself too large, return a deterministic discovery projection; knowledge_get
 * remains the freshly authorized full-record path.
 */
export function selectKnowledgeBrowseRecords(input: {
  entries: KnowledgeBrowseEntry[];
  hasMoreAfterEntries: boolean;
}): KnowledgeBrowseResponse {
  const entries = input.entries.slice(0, KNOWLEDGE_BROWSE_MAX_LIMIT);
  const selected = entries.map((entry) => entry.record);
  let omittedForResponseBudget = 0;
  let compactedRecordCount = 0;
  let response = knowledgeBrowseResponse({
    records: selected,
    nextCursor: input.hasMoreAfterEntries ? (entries.at(-1)?.cursorAfter ?? null) : null,
    hasMore: input.hasMoreAfterEntries,
    omittedForResponseBudget,
    compactedRecordCount,
  });
  while (
    selected.length > 1 &&
    knowledgeBrowseResponseBytes(response) > KNOWLEDGE_BROWSE_MAX_RESPONSE_BYTES
  ) {
    selected.pop();
    omittedForResponseBudget += 1;
    response = knowledgeBrowseResponse({
      records: selected,
      nextCursor: entries[selected.length - 1]?.cursorAfter ?? null,
      hasMore: true,
      omittedForResponseBudget,
      compactedRecordCount,
    });
  }
  if (
    selected.length === 1 &&
    knowledgeBrowseResponseBytes(response) > KNOWLEDGE_BROWSE_MAX_RESPONSE_BYTES
  ) {
    selected[0] = compactKnowledgeBrowseRecord(selected[0]!);
    compactedRecordCount = 1;
    response = knowledgeBrowseResponse({
      records: selected,
      nextCursor:
        omittedForResponseBudget > 0 || input.hasMoreAfterEntries
          ? (entries[0]?.cursorAfter ?? null)
          : null,
      hasMore: omittedForResponseBudget > 0 || input.hasMoreAfterEntries,
      omittedForResponseBudget,
      compactedRecordCount,
    });
  }
  if (knowledgeBrowseResponseBytes(response) > KNOWLEDGE_BROWSE_MAX_RESPONSE_BYTES) {
    throw new Error("knowledge browse discovery projection exceeds the response budget");
  }
  return response;
}

function compactKnowledgeBrowseRecord(record: KnowledgeRecord): KnowledgeRecord {
  const fields = new Set<KnowledgeRecord["projection"]["fields"][number]>([
    ...record.projection.fields,
    "content.body",
    "content.summary",
    "content.topics",
    "content.metadata",
    "provenance.source.uri",
    "provenance.source.externalId",
    "provenance.source.title",
    "provenance.source.author",
    "provenance.source.version",
    "provenance.citation",
  ]);
  return {
    ...record,
    content: {
      format: "markdown",
      body: null,
      summary: null,
      topics: [],
      metadata: {},
    },
    provenance: {
      ...record.provenance,
      source: {
        ...record.provenance.source,
        uri: null,
        externalId: null,
        title: null,
        author: null,
        version: null,
      },
      citation: null,
    },
    links: record.links.filter((link) => link.target.kind === "knowledge"),
    projection: {
      truncated: true,
      fields: [...fields].sort(),
    },
  };
}

function knowledgeBrowseResponse(input: {
  records: KnowledgeRecord[];
  nextCursor: string | null;
  hasMore: boolean;
  omittedForResponseBudget: number;
  compactedRecordCount: number;
}): KnowledgeBrowseResponse {
  const response: KnowledgeBrowseResponse = {
    records: [...input.records],
    nextCursor: input.nextCursor,
    hasMore: input.hasMore,
    selection: {
      omitted: { forResponseBudget: input.omittedForResponseBudget },
      compactedRecordCount: input.compactedRecordCount,
      budget: {
        maxResults: KNOWLEDGE_BROWSE_MAX_LIMIT as 50,
        maxResponseBytes: KNOWLEDGE_BROWSE_MAX_RESPONSE_BYTES as 65_536,
        responseBytes: 0,
        tokenEstimateBytesPerToken: KNOWLEDGE_SEARCH_TOKEN_ESTIMATE_BYTES_PER_TOKEN as 4,
        estimatedTokens: 0,
        maxEstimatedTokens: Math.ceil(
          KNOWLEDGE_BROWSE_MAX_RESPONSE_BYTES / KNOWLEDGE_SEARCH_TOKEN_ESTIMATE_BYTES_PER_TOKEN,
        ) as 16_384,
      },
    },
  };
  for (let index = 0; index < 8; index += 1) {
    const responseBytes = knowledgeBrowseResponseBytes(response);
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

function knowledgeBrowseResponseBytes(response: KnowledgeBrowseResponse): number {
  return Buffer.byteLength(JSON.stringify(response), "utf8");
}

/** Fetch one stable Knowledge record with a fresh authorization check. */
export async function getEffectiveKnowledgeRecord(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    initiatingSubjectId: string;
    surface?: "human" | "agent" | undefined;
    id: string;
    agentAuthority?: AgentDocumentAuthorityContext | undefined;
  },
): Promise<KnowledgeRecord | null> {
  const initiatingSubjectId = canonicalEffectiveDocumentSubject(input.initiatingSubjectId);
  const target = parseKnowledgeRecordId(input.id);
  const access = await resolveEffectiveDocumentAccess(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    initiatingSubjectId,
    surface: input.surface ?? "agent",
    agentAuthority: input.agentAuthority,
  });
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    access,
    async (scopedDb) => {
      if (target.kind === "document") {
        const [row] = await scopedDb
          .select({
            document: schema.documents,
            citation: googleDriveCitationProjection(input.workspaceId, access),
            firstChunkId: schema.documentChunks.id,
          })
          .from(schema.documents)
          .leftJoin(
            schema.documentChunks,
            and(
              eq(schema.documentChunks.accountId, schema.documents.accountId),
              eq(schema.documentChunks.documentId, schema.documents.id),
              eq(schema.documentChunks.chunkIndex, 0),
            ),
          )
          .where(
            and(
              eq(schema.documents.accountId, input.accountId),
              eq(schema.documents.id, target.id),
              eq(schema.documents.status, "ready"),
              ...documentAccessConditions(input.workspaceId, access),
            ),
          )
          .limit(1);
        return row ? knowledgeDocumentRecord(row.document, row.citation, row.firstChunkId) : null;
      }
      const [row] = await scopedDb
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
            eq(schema.documentChunks.id, target.id),
            eq(schema.documents.status, "ready"),
            ...documentAccessConditions(input.workspaceId, access),
          ),
        )
        .limit(1);
      return row
        ? knowledgeChunkRecord(row.document, row.chunk, row.citation, {
            previousChunkId: row.previousChunkId,
            nextChunkId: row.nextChunkId,
          })
        : null;
    },
  );
}

/**
 * Browse top-level authorized documents or the chunks of one authorized
 * document. The cursor is opaque and bound to the caller, workspace, parent,
 * and filters. It can change pagination position but can never widen scope.
 */
export async function browseEffectiveKnowledge(
  db: Database,
  input: EffectiveKnowledgeBrowseInput,
): Promise<KnowledgeBrowseResponse> {
  const initiatingSubjectId = canonicalEffectiveDocumentSubject(input.initiatingSubjectId);
  const limit = input.limit ?? 20;
  if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
    throw new Error("knowledge browse limit must be between 1 and 50");
  }
  const topic = input.topic === undefined ? null : (cleanString(input.topic) ?? null);
  if (input.topic !== undefined && (!topic || topic !== input.topic || topic.length > 256)) {
    throw new Error("knowledge browse topic is invalid");
  }
  const sourceKinds = [...new Set(input.sourceKinds ?? [])].sort();
  const parent = input.parentId ? parseKnowledgeRecordId(input.parentId) : null;
  if (parent?.kind === "document_chunk") {
    throw new Error("knowledge browse parent must be a document record");
  }
  if (parent && (topic || sourceKinds.length > 0)) {
    throw new Error("knowledge browse document contents do not accept topic/source filters");
  }
  const cursorScope: KnowledgeBrowseCursorScope = {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    initiatingSubjectId,
    parentId: parent ? `${parent.kind}:${parent.id}` : null,
    topic,
    sourceKinds,
  };
  const topLevelAfter =
    !parent && input.cursor ? decodeKnowledgeBrowseCursor(input.cursor, cursorScope) : 0n;
  const access = await resolveEffectiveDocumentAccess(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    initiatingSubjectId,
    surface: input.surface ?? "agent",
    agentAuthority: input.agentAuthority,
  });
  return await withDocumentAccountRls(
    db,
    input.accountId,
    input.workspaceId,
    access,
    async (scopedDb) => {
      if (parent) {
        const [authorizedParent] = await scopedDb
          .select({
            id: schema.documents.id,
            indexSequence: schema.documents.indexSequence,
          })
          .from(schema.documents)
          .where(
            and(
              eq(schema.documents.accountId, input.accountId),
              eq(schema.documents.id, parent.id),
              eq(schema.documents.status, "ready"),
              ...documentAccessConditions(input.workspaceId, access),
            ),
          )
          .limit(1);
        if (!authorizedParent) {
          return selectKnowledgeBrowseRecords({
            entries: [],
            hasMoreAfterEntries: false,
          });
        }
        if (authorizedParent.indexSequence === null) {
          throw new Error("ready knowledge document is missing its index revision");
        }
        const parentCursorScope: KnowledgeBrowseCursorScope = {
          ...cursorScope,
          parentRevision: authorizedParent.indexSequence.toString(),
        };
        const after = input.cursor
          ? decodeKnowledgeBrowseCursor(input.cursor, parentCursorScope)
          : 0n;
        if (after > 2_147_483_648n) {
          throw new Error("invalid knowledge browse cursor");
        }
        const rows = await scopedDb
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
              eq(schema.documentChunks.accountId, input.accountId),
              eq(schema.documentChunks.documentId, parent.id),
              gt(schema.documentChunks.chunkIndex, Number(after) - 1),
              eq(schema.documents.status, "ready"),
              eq(schema.documents.indexSequence, authorizedParent.indexSequence),
              ...documentAccessConditions(input.workspaceId, access),
            ),
          )
          .orderBy(asc(schema.documentChunks.chunkIndex))
          .limit(limit + 1);
        const hasMore = rows.length > limit;
        const page = rows.slice(0, limit);
        return selectKnowledgeBrowseRecords({
          entries: page.map((row) => ({
            record: knowledgeChunkRecord(row.document, row.chunk, row.citation, {
              previousChunkId: row.previousChunkId,
              nextChunkId: row.nextChunkId,
            }),
            cursorAfter: encodeKnowledgeBrowseCursor(
              parentCursorScope,
              BigInt(row.chunk.chunkIndex + 1),
            ),
          })),
          hasMoreAfterEntries: hasMore,
        });
      }

      const conditions: SQL[] = [
        eq(schema.documents.accountId, input.accountId),
        eq(schema.documents.status, "ready"),
        isNotNull(schema.documents.indexSequence),
        gt(schema.documents.indexSequence, topLevelAfter),
        ...documentAccessConditions(input.workspaceId, access),
      ];
      if (topic) conditions.push(sql`${schema.documents.topics} ? ${topic}`);
      if (sourceKinds.length > 0)
        conditions.push(inArray(schema.documents.sourceKind, sourceKinds));
      const rows = await scopedDb
        .select({
          document: schema.documents,
          citation: googleDriveCitationProjection(input.workspaceId, access),
          firstChunkId: schema.documentChunks.id,
        })
        .from(schema.documents)
        .leftJoin(
          schema.documentChunks,
          and(
            eq(schema.documentChunks.accountId, schema.documents.accountId),
            eq(schema.documentChunks.documentId, schema.documents.id),
            eq(schema.documentChunks.chunkIndex, 0),
          ),
        )
        .where(and(...conditions))
        .orderBy(asc(schema.documents.indexSequence))
        .limit(limit + 1);
      const hasMore = rows.length > limit;
      const page = rows.slice(0, limit);
      return selectKnowledgeBrowseRecords({
        entries: page.map((row) => {
          if (row.document.indexSequence === null) {
            throw new Error("ready knowledge document is missing its index revision");
          }
          return {
            record: knowledgeDocumentRecord(row.document, row.citation, row.firstChunkId),
            cursorAfter: encodeKnowledgeBrowseCursor(cursorScope, row.document.indexSequence),
          };
        }),
        hasMoreAfterEntries: hasMore,
      });
    },
  );
}

type KnowledgeBrowseCursorScope = {
  accountId: string;
  workspaceId: string;
  initiatingSubjectId: string;
  parentId: string | null;
  parentRevision?: string | null | undefined;
  topic: string | null;
  sourceKinds: readonly string[];
};

export function encodeKnowledgeBrowseCursor(
  scope: KnowledgeBrowseCursorScope,
  position: bigint,
): string {
  if (position < 0n) throw new Error("knowledge browse cursor position is invalid");
  const version = knowledgeBrowseCursorVersion(scope);
  return Buffer.from(
    JSON.stringify({
      v: version,
      s: knowledgeBrowseCursorScope(scope),
      q: position.toString(),
    }),
    "utf8",
  ).toString("base64url");
}

export function decodeKnowledgeBrowseCursor(
  value: string,
  scope: KnowledgeBrowseCursorScope,
): bigint {
  try {
    if (!value || value.length > KNOWLEDGE_BROWSE_CURSOR_MAX_CHARS) {
      throw new Error("cursor length");
    }
    const bytes = Buffer.from(value, "base64url");
    if (bytes.toString("base64url") !== value) throw new Error("cursor encoding");
    const parsed = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
    const expectedVersion = knowledgeBrowseCursorVersion(scope);
    if (
      Object.keys(parsed).sort().join(",") !== "q,s,v" ||
      parsed.v !== expectedVersion ||
      typeof parsed.s !== "string" ||
      typeof parsed.q !== "string" ||
      !/^(0|[1-9][0-9]*)$/.test(parsed.q)
    ) {
      throw new Error("cursor payload");
    }
    if (parsed.s !== knowledgeBrowseCursorScope(scope)) {
      throw new Error("knowledge browse cursor belongs to a different scope");
    }
    const position = BigInt(parsed.q);
    if (position > 9_223_372_036_854_775_807n) throw new Error("cursor position");
    return position;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "knowledge browse cursor belongs to a different scope"
    ) {
      throw error;
    }
    throw new Error("invalid knowledge browse cursor", { cause: error });
  }
}

function knowledgeBrowseCursorScope(scope: KnowledgeBrowseCursorScope): string {
  const version = knowledgeBrowseCursorVersion(scope);
  const hash = createHash("sha256")
    .update(`opengeni:knowledge-browse-cursor:v${version}\0`)
    .update(scope.accountId)
    .update("\0")
    .update(scope.workspaceId)
    .update("\0")
    .update(canonicalEffectiveDocumentSubject(scope.initiatingSubjectId))
    .update("\0")
    .update(scope.parentId ?? "")
    .update("\0");
  if (version === 2) hash.update(scope.parentRevision!).update("\0");
  return hash
    .update(scope.topic ?? "")
    .update("\0")
    .update([...scope.sourceKinds].sort().join("\0"))
    .digest("hex");
}

function knowledgeBrowseCursorVersion(scope: KnowledgeBrowseCursorScope): 1 | 2 {
  if (!scope.parentId) return 1;
  if (!scope.parentRevision || !/^[1-9][0-9]*$/.test(scope.parentRevision)) {
    throw new Error("knowledge browse parent cursor requires an exact document revision");
  }
  return 2;
}

function parseKnowledgeRecordId(value: string): {
  kind: "document" | "document_chunk";
  id: string;
} {
  const match =
    /^(document|document_chunk):([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/iu.exec(
      value,
    );
  if (!match) throw new Error("invalid knowledge record id");
  return {
    kind: match[1] as "document" | "document_chunk",
    id: match[2]!.toLowerCase(),
  };
}

function knowledgeDocumentRecord(
  document: typeof schema.documents.$inferSelect,
  citation: unknown = null,
  firstChunkId: string | null = null,
): KnowledgeRecord {
  if (!document.indexedAt) throw new Error(`Ready document is missing indexed_at: ${document.id}`);
  const projected = projectKnowledgeRecord({
    title: document.title,
    body: document.summary,
    summary: document.summary,
    topics: document.topics,
    metadata: { parser: document.parser, chunkCount: document.chunkCount },
    source: knowledgeSource(document),
  });
  return {
    id: `document:${document.id}`,
    kind: "document",
    title: projected.title,
    content: projected.content,
    authority: { kind: normalizeDocumentAuthorityKind(document.authorityKind) },
    provenance: {
      source: projected.source,
      indexedAt: document.indexedAt.toISOString(),
      citation: parseKnowledgeProviderCitation(citation),
    },
    lifecycle: { state: "active", updatedAt: document.updatedAt.toISOString() },
    quality: knowledgeQuality(document),
    links: [
      ...(firstChunkId
        ? [
            {
              relation: "contents" as const,
              target: {
                kind: "knowledge" as const,
                id: `document_chunk:${firstChunkId}` as const,
              },
            },
          ]
        : []),
      ...knowledgeSourceLinks(projected.source.uri),
    ],
    projection: projected.projection,
  };
}

function knowledgeChunkRecord(
  document: typeof schema.documents.$inferSelect,
  chunk: typeof schema.documentChunks.$inferSelect,
  citation: unknown = null,
  traversal: {
    previousChunkId: string | null;
    nextChunkId: string | null;
  } = { previousChunkId: null, nextChunkId: null },
): KnowledgeRecord {
  if (!document.indexedAt) throw new Error(`Ready document is missing indexed_at: ${document.id}`);
  const projected = projectKnowledgeRecord({
    title: document.title,
    body: chunk.text,
    summary: document.summary,
    topics: document.topics,
    metadata: { ...chunk.metadata, chunkIndex: chunk.chunkIndex },
    source: knowledgeSource(document),
  });
  return {
    id: `document_chunk:${chunk.id}`,
    kind: "document_chunk",
    title: projected.title,
    content: projected.content,
    authority: { kind: normalizeDocumentAuthorityKind(document.authorityKind) },
    provenance: {
      source: projected.source,
      indexedAt: document.indexedAt.toISOString(),
      citation: parseKnowledgeProviderCitation(citation),
    },
    lifecycle: { state: "active", updatedAt: document.updatedAt.toISOString() },
    quality: knowledgeQuality(document),
    links: [
      {
        relation: "parent",
        target: { kind: "knowledge", id: `document:${document.id}` },
      },
      ...(traversal.previousChunkId
        ? [
            {
              relation: "previous" as const,
              target: {
                kind: "knowledge" as const,
                id: `document_chunk:${traversal.previousChunkId}` as const,
              },
            },
          ]
        : []),
      ...(traversal.nextChunkId
        ? [
            {
              relation: "next" as const,
              target: {
                kind: "knowledge" as const,
                id: `document_chunk:${traversal.nextChunkId}` as const,
              },
            },
          ]
        : []),
      ...knowledgeSourceLinks(projected.source.uri),
    ],
    projection: projected.projection,
  };
}

function knowledgeSource(document: typeof schema.documents.$inferSelect) {
  return {
    kind: normalizeKnowledgeSourceKind(document.sourceKind),
    uri: document.sourceUri,
    externalId: document.sourceExternalId,
    title: document.sourceTitle,
    author: document.sourceAuthor,
    createdAt: document.sourceCreatedAt?.toISOString() ?? null,
    updatedAt: document.sourceUpdatedAt?.toISOString() ?? null,
    version: document.sourceVersion,
  };
}

function knowledgeQuality(
  document: typeof schema.documents.$inferSelect,
): KnowledgeRecord["quality"] {
  if (!document.indexedAt) throw new Error(`Ready document is missing indexed_at: ${document.id}`);
  return {
    trust: "sourced",
    freshnessAt: (document.sourceUpdatedAt ?? document.indexedAt).toISOString(),
    conflict: "not_evaluated",
    correction: "current_source_version",
  };
}

function knowledgeSourceLinks(sourceUri: string | null): KnowledgeRecord["links"] {
  return sourceUri ? [{ relation: "source", target: { kind: "external", uri: sourceUri } }] : [];
}

/**
 * These structural targets are selected inside the same authorization-scoped
 * transaction as their owning record. Only opaque ids are projected; titles,
 * source fields, and content require a subsequent freshly authorized get.
 */
function knowledgePreviousChunkIdProjection(): SQL<string | null> {
  return sql<string | null>`(
    select knowledge_previous_chunk.id
    from document_chunks knowledge_previous_chunk
    where knowledge_previous_chunk.account_id = ${schema.documentChunks.accountId}
      and knowledge_previous_chunk.document_id = ${schema.documentChunks.documentId}
      and knowledge_previous_chunk.chunk_index < ${schema.documentChunks.chunkIndex}
    order by knowledge_previous_chunk.chunk_index desc
    limit 1
  )`;
}

function knowledgeNextChunkIdProjection(): SQL<string | null> {
  return sql<string | null>`(
    select knowledge_next_chunk.id
    from document_chunks knowledge_next_chunk
    where knowledge_next_chunk.account_id = ${schema.documentChunks.accountId}
      and knowledge_next_chunk.document_id = ${schema.documentChunks.documentId}
      and knowledge_next_chunk.chunk_index > ${schema.documentChunks.chunkIndex}
    order by knowledge_next_chunk.chunk_index asc
    limit 1
  )`;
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

type SearchRowBase = Omit<
  DocumentSearchResult,
  "score" | "matchType" | "vectorScore" | "keywordScore"
>;
type CombinedSearchRow = SearchRowBase & {
  vectorScore: number | null;
  keywordScore: number | null;
};

export function resolveDocumentAuthority(input: {
  kind?: DocumentAuthorityKind | undefined;
  legacyVisibility?: DocumentVisibility | undefined;
  workspaceId: string;
  initiatingSubjectId?: string | null | undefined;
}): DocumentAuthority {
  const legacyKind = input.legacyVisibility === "private" ? "personal" : "workspace";
  const kind = input.kind ?? legacyKind;
  if (
    input.kind &&
    input.legacyVisibility &&
    (input.legacyVisibility === "private") !== (input.kind === "personal")
  ) {
    throw new Error("document authorityKind conflicts with legacy visibility");
  }
  if (kind === "organization") {
    return { kind, workspaceId: null, subjectId: null };
  }
  if (kind === "workspace") {
    return { kind, workspaceId: input.workspaceId, subjectId: null };
  }
  const subjectId = cleanString(input.initiatingSubjectId ?? null);
  if (!subjectId) throw new Error("personal documents require an initiating subject");
  if (new TextEncoder().encode(subjectId).byteLength > DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES) {
    throw new Error(
      `personal document initiating subject exceeds ${DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES} UTF-8 bytes`,
    );
  }
  return { kind, workspaceId: input.workspaceId, subjectId };
}

async function withDocumentRls<T>(
  db: Database,
  workspaceId: string,
  access: DocumentAccessFilter | undefined,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  const subjectId = cleanString(access?.viewerSubjectId ?? null);
  return subjectId
    ? await withWorkspaceSubjectRls(db, workspaceId, subjectId, fn)
    : await withWorkspaceRls(db, workspaceId, fn);
}

async function withDocumentAccountRls<T>(
  db: Database,
  accountId: string,
  workspaceId: string,
  access: DocumentAccessFilter | undefined,
  fn: (db: Database) => Promise<T>,
): Promise<T> {
  const context = await assertDocumentAccountWorkspace(db, accountId, workspaceId);
  const subjectId = cleanString(access?.viewerSubjectId ?? null);
  return await withRlsContext(db, context, async (scopedDb) => {
    if (subjectId) await setSubjectRlsContext(scopedDb, subjectId);
    return await fn(scopedDb);
  });
}

async function assertDocumentAccountWorkspace(
  db: Database,
  accountId: string,
  workspaceId: string,
) {
  const context = await rlsContextForWorkspace(db, workspaceId);
  if (context.accountId !== accountId) {
    throw new Error("document account/workspace authority mismatch");
  }
  return context;
}

export async function resolveEffectiveDocumentAccess(
  _db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    initiatingSubjectId: string;
    surface: "human" | "agent";
    agentAuthority?: AgentDocumentAuthorityContext | undefined;
  },
): Promise<DocumentAccessFilter> {
  if (input.surface === "human") {
    return { viewerSubjectId: input.initiatingSubjectId };
  }
  return {
    agentOnly: true,
    viewerSubjectId: input.initiatingSubjectId,
    authorizedPersonalAttempt: input.agentAuthority
      ? {
          accountId: input.accountId,
          workspaceId: input.workspaceId,
          sessionId: input.agentAuthority.sessionId,
          attemptId: input.agentAuthority.attemptId,
        }
      : undefined,
  };
}

/**
 * Visibility/agent scoping shared by every document read path. Fail-closed:
 * with no filter supplied, private documents are invisible.
 */
function documentAccessConditions(
  workspaceId: string,
  access: DocumentAccessFilter | undefined,
): SQL[] {
  const organization = eq(schema.documents.authorityKind, "organization");
  const workspace = and(
    eq(schema.documents.authorityKind, "workspace"),
    eq(schema.documents.authorityWorkspaceId, workspaceId),
  );
  const viewer = cleanString(access?.viewerSubjectId ?? null);
  const personalAttempt = access?.authorizedPersonalAttempt;
  const authorizedPersonal = personalAttempt
    ? sql`${schema.documents.id} IN (
        SELECT resolve_session_attempt_personal_document_reads(
          ${personalAttempt.accountId}::uuid,
          ${personalAttempt.workspaceId}::uuid,
          ${personalAttempt.sessionId}::uuid,
          ${personalAttempt.attemptId}::uuid
        )
      )`
    : sql`false`;
  const personal = viewer
    ? and(
        eq(schema.documents.authorityKind, "personal"),
        eq(schema.documents.authoritySubjectId, viewer),
        access?.agentOnly
          ? (or(
              and(
                isNull(schema.documents.authorityId),
                eq(schema.documents.authorityWorkspaceId, workspaceId),
              ),
              and(isNotNull(schema.documents.authorityId), authorizedPersonal),
            ) ?? authorizedPersonal)
          : (or(
              eq(schema.documents.authorityWorkspaceId, workspaceId),
              isNull(schema.documents.authorityWorkspaceId),
            ) ?? eq(schema.documents.authorityWorkspaceId, workspaceId)),
      )
    : undefined;
  const authority = viewer
    ? (or(organization, workspace, personal) ?? organization)
    : (or(organization, workspace) ?? organization);
  const viewerSql = viewer ? sql`${viewer}` : sql`NULL::text`;
  const providerAuthorization = sql`google_drive_file_authorized(
    ${schema.documents.accountId},
    ${workspaceId}::uuid,
    ${viewerSql},
    ${schema.documents.fileId}
  )`;
  if (access?.agentOnly) {
    return [eq(schema.documents.agentAccess, true), authority, providerAuthorization];
  }
  return [authority, providerAuthorization];
}

function documentMatchesAccess(
  document: Pick<
    DocumentAccessRecord,
    | "id"
    | "authorityId"
    | "authorityKind"
    | "authorityWorkspaceId"
    | "authoritySubjectId"
    | "agentAccess"
  >,
  workspaceId: string,
  access: DocumentAccessFilter | undefined,
): boolean {
  if (access?.agentOnly) {
    return (
      document.agentAccess &&
      (document.authorityKind !== "personal" || document.authorityId === null) &&
      canViewDocument(document, access.viewerSubjectId, workspaceId)
    );
  }
  return canViewDocument(document, access?.viewerSubjectId, workspaceId);
}

function canonicalDocumentAuthoritySubject(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const subjectId = cleanString(value);
  if (!subjectId || subjectId !== value) return undefined;
  if (new TextEncoder().encode(subjectId).byteLength > DOCUMENT_AUTHORITY_SUBJECT_MAX_BYTES) {
    return undefined;
  }
  return subjectId;
}

/**
 * Whether a single already-fetched document is readable in this workspace.
 *
 * Keep this compatibility predicate as strict as SQL/RLS: legacy personal
 * authority remains origin-workspace anchored while activated personal
 * authority has a null workspace and follows the exact owner within the org.
 */
export function canViewDocument(
  document: Pick<DocumentAccessRecord, "authorityKind" | "authoritySubjectId"> & {
    authorityWorkspaceId?: string | null | undefined;
  },
  viewerSubjectId: string | null | undefined,
  workspaceId?: string | null | undefined,
): boolean {
  if (document.authorityKind === "organization") {
    return document.authorityWorkspaceId === null && document.authoritySubjectId === null;
  }
  const normalizedWorkspaceId = cleanString(workspaceId ?? null);
  if (!normalizedWorkspaceId) {
    return false;
  }
  if (document.authorityKind === "workspace") {
    return (
      document.authorityWorkspaceId === normalizedWorkspaceId &&
      document.authoritySubjectId === null
    );
  }
  if (document.authorityKind === "personal") {
    const authoritySubjectId = canonicalDocumentAuthoritySubject(document.authoritySubjectId);
    const viewer = canonicalDocumentAuthoritySubject(viewerSubjectId);
    return (
      !!authoritySubjectId &&
      authoritySubjectId === viewer &&
      (document.authorityWorkspaceId === null ||
        document.authorityWorkspaceId === normalizedWorkspaceId)
    );
  }
  return false;
}

type DocumentAccessRecord = {
  id: string;
  authorityId: string | null;
  authorityKind: string;
  authorityWorkspaceId: string | null;
  authoritySubjectId: string | null;
  agentAccess: boolean;
};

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

function mapSearchRowBase(row: {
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

function googleDriveCitationProjection(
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

function parseKnowledgeProviderCitation(value: unknown): KnowledgeProviderCitationValue | null {
  return value === null || value === undefined ? null : KnowledgeProviderCitation.parse(value);
}

function mergeDocumentSearchRows(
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

function normalizeKeywordScore(rank: number): number {
  if (!Number.isFinite(rank) || rank <= 0) {
    return 0;
  }
  return rank / (rank + 1);
}

function roundScore(value: number): number {
  return Number(value.toFixed(6));
}

export async function parseDocumentBytes(
  bytes: Uint8Array,
  file: FileAsset,
  parser: DocumentParser = new LiteParseDocumentParser(),
): Promise<ParsedDocument> {
  return await parser.parse(bytes, file);
}

export function chunkText(
  text: string,
  maxChars = DEFAULT_DOCUMENT_CHUNK_SIZE,
  overlapChars = DEFAULT_DOCUMENT_CHUNK_OVERLAP,
): string[] {
  if (overlapChars >= maxChars) {
    throw new Error("chunk overlap must be smaller than chunk size");
  }
  const normalized = text
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .trim();
  if (!normalized) return [];
  const paragraphs = normalized
    .split(/\n{2,}/)
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const chunks: string[] = [];
  let current = "";
  for (const paragraph of paragraphs.length > 0 ? paragraphs : [normalized.replace(/\s+/g, " ")]) {
    for (const part of splitOversizedText(paragraph, maxChars)) {
      if (!current) {
        current = part;
      } else if (current.length + 1 + part.length <= maxChars) {
        current = `${current} ${part}`;
      } else {
        chunks.push(current);
        current = withOverlap(current, overlapChars, part, maxChars);
      }
    }
  }
  if (current) chunks.push(current);
  return chunks.map((chunk) => chunk.trim()).filter(Boolean);
}

export function deterministicEmbedding(
  text: string,
  dimensions = DEFAULT_DOCUMENT_EMBEDDING_DIMENSIONS,
): number[] {
  const values = new Array(dimensions).fill(0);
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  for (const token of tokens) {
    let hash = 2166136261;
    for (const char of token) {
      hash ^= char.codePointAt(0) ?? 0;
      hash = Math.imul(hash, 16777619);
    }
    values[Math.abs(hash) % dimensions] += 1;
  }
  const norm = Math.hypot(...values) || 1;
  return values.map((value) => Number((value / norm).toFixed(6)));
}

async function requireReadyFile(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    subjectId: string | null;
    fileId: string;
  },
): Promise<FileAsset> {
  const [file] = await getFilesForSubject(db, {
    accountId: input.accountId,
    workspaceId: input.workspaceId,
    subjectId: input.subjectId,
    fileIds: [input.fileId],
  });
  if (!file) throw new Error(`File not found: ${input.fileId}`);
  if (file.status !== "ready") {
    throw new Error(`File ${input.fileId} is ${file.status}`);
  }
  return file;
}

function validateEmbedding(values: number[], dimensions: number, model: string): number[] {
  if (values.length !== dimensions) {
    throw new Error(
      `Embedding model ${model} returned ${values.length} dimensions; expected ${dimensions}`,
    );
  }
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error(`Embedding model ${model} returned non-finite values`);
  }
  return values;
}

function isTextLike(file: FileAsset): boolean {
  const contentType = file.contentType.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  const filename = file.filename.toLowerCase();
  return (
    contentType.startsWith("text/") ||
    contentType === "application/json" ||
    contentType === "application/xml" ||
    contentType === "application/x-yaml" ||
    contentType === "application/yaml" ||
    contentType === "message/rfc822" ||
    filename.endsWith(".txt") ||
    filename.endsWith(".log") ||
    filename.endsWith(".md") ||
    filename.endsWith(".markdown") ||
    filename.endsWith(".json") ||
    filename.endsWith(".yaml") ||
    filename.endsWith(".yml") ||
    filename.endsWith(".csv") ||
    filename.endsWith(".tsv") ||
    filename.endsWith(".xml") ||
    filename.endsWith(".html") ||
    filename.endsWith(".htm") ||
    filename.endsWith(".eml")
  );
}

function splitOversizedText(text: string, maxChars: number): string[] {
  if (text.length <= maxChars) return [text];
  const out: string[] = [];
  let remaining = text;
  while (remaining.length > maxChars) {
    const window = remaining.slice(0, maxChars + 1);
    const breakAt = Math.max(
      window.lastIndexOf(". "),
      window.lastIndexOf("? "),
      window.lastIndexOf("! "),
      window.lastIndexOf("; "),
      window.lastIndexOf(", "),
      window.lastIndexOf(" "),
    );
    const end = breakAt > Math.floor(maxChars * 0.5) ? breakAt + 1 : maxChars;
    out.push(remaining.slice(0, end).trim());
    remaining = remaining.slice(end).trim();
  }
  if (remaining) out.push(remaining);
  return out;
}

function withOverlap(
  previous: string,
  overlapChars: number,
  next: string,
  maxChars: number,
): string {
  if (overlapChars <= 0) return next;
  const overlap = previous
    .slice(Math.max(0, previous.length - overlapChars))
    .replace(/^\S+\s+/, "")
    .trim();
  const candidate = overlap ? `${overlap} ${next}` : next;
  return candidate.length <= maxChars ? candidate : next;
}

function cleanString(value: string | undefined | null): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function cleanStringArray(values: string[] | undefined | null): string[] {
  return [...new Set((values ?? []).map((value) => value.trim()).filter(Boolean))];
}

function parseOptionalDate(value: string | undefined): Date | null {
  const trimmed = cleanString(value);
  if (!trimmed) {
    return null;
  }
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid source timestamp: ${trimmed}`);
  }
  return date;
}

function normalizeKnowledgeSourceKind(value: string): KnowledgeSourceKind {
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

function vectorLiteral(values: number[]): string {
  return `[${values.join(",")}]`;
}

function mapDocumentBase(row: typeof schema.documentBases.$inferSelect): DocumentBase {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    name: row.name,
    description: row.description,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

function mapDocument(row: typeof schema.documents.$inferSelect): Document {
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

function mapIndexedDocumentSummary(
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

function normalizeDocumentAuthorityKind(value: string): DocumentAuthorityKind {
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
