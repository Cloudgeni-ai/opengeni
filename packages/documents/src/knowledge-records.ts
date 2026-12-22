import * as schema from "@opengeni/db/schema";
import type { KnowledgeRecord } from "@opengeni/contracts";
import type { Database } from "@opengeni/db";
import { type SQL, and, eq, sql } from "drizzle-orm";
import {
  canonicalEffectiveDocumentSubject,
  documentAccessConditions,
  resolveEffectiveDocumentAccess,
  withDocumentAccountRls,
} from "./access";
import { projectKnowledgeRecord } from "./knowledge-projection";
import { normalizeDocumentAuthorityKind, normalizeKnowledgeSourceKind } from "./rows";
import { googleDriveCitationProjection, parseKnowledgeProviderCitation } from "./search-rows";
import type { AgentDocumentAuthorityContext } from "./types";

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

export function parseKnowledgeRecordId(value: string): {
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

export function knowledgeDocumentRecord(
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

export function knowledgeChunkRecord(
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
export function knowledgePreviousChunkIdProjection(): SQL<string | null> {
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

export function knowledgeNextChunkIdProjection(): SQL<string | null> {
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
