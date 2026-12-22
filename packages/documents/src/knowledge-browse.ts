import * as schema from "@opengeni/db/schema";
import {
  KNOWLEDGE_BROWSE_CURSOR_MAX_CHARS,
  KNOWLEDGE_BROWSE_MAX_LIMIT,
  KNOWLEDGE_BROWSE_MAX_RESPONSE_BYTES,
  KNOWLEDGE_SEARCH_TOKEN_ESTIMATE_BYTES_PER_TOKEN,
  type KnowledgeBrowseResponse,
  type KnowledgeRecord,
} from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import { type SQL, and, asc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import {
  canonicalEffectiveDocumentSubject,
  documentAccessConditions,
  resolveEffectiveDocumentAccess,
  withDocumentAccountRls,
} from "./access";
import {
  knowledgeChunkRecord,
  knowledgeDocumentRecord,
  knowledgeNextChunkIdProjection,
  knowledgePreviousChunkIdProjection,
  parseKnowledgeRecordId,
} from "./knowledge-records";
import { googleDriveCitationProjection } from "./search-rows";
import type { EffectiveKnowledgeBrowseInput } from "./types";
import { cleanString } from "./values";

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
