import type {
  KnowledgeMemory,
  KnowledgeMemoryKind,
  KnowledgeMemoryStatus,
  KnowledgeSourceRef,
} from "@opengeni/contracts";
import { type SQL, and, desc, eq, inArray, ne, sql } from "drizzle-orm";
import * as schema from "../schema";
import { cleanDbString, confidenceToStorage, requireDbString } from "../column-values";
import { type Database, withRlsContext, withWorkspaceRls } from "../database";
import {
  LOSSLESS_CONTENT_CODEC_VERSION,
  fromPostgresLosslessText,
  withLosslessContentWriteVersion,
} from "../lossless-json";
import {
  MEMORY_TEXT_MAX_CHARS,
  MEMORY_VISIBLE_RECORD_CAP,
  type MemoryAgentScope,
  hashMemoryText,
  isMemoryTextTooLong,
  memoryTextForStorage,
  normalizeMemoryText,
} from "../memory-domain";
import { mapKnowledgeMemory } from "./rows";
import {
  type MemoryEmbedder,
  agentVisibleMemoryStatuses,
  findVisibleMemoryByTextHash,
  isVisibleTextHashUniqueViolation,
  memoryAgentReadScopes,
  memoryScopeVisibilityFilter,
  visibleTextHashConflictMessage,
  withMemoryScopeRlsContext,
} from "./workspace-memories";

export type CreateKnowledgeMemoryInput = {
  accountId: string;
  workspaceId: string;
  status?: KnowledgeMemoryStatus | undefined;
  kind?: KnowledgeMemoryKind | undefined;
  scope?: string | undefined;
  text: string;
  sourceRefs?: KnowledgeSourceRef[] | undefined;
  confidence?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
  createdBySessionId?: string | null | undefined;
};

export type UpdateKnowledgeMemoryInput = {
  status?: KnowledgeMemoryStatus | undefined;
  kind?: KnowledgeMemoryKind | undefined;
  scope?: string | undefined;
  text?: string | undefined;
  sourceRefs?: KnowledgeSourceRef[] | undefined;
  confidence?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
  reviewedBy?: string | null | undefined;
  pinned?: boolean | undefined;
};

export type ListKnowledgeMemoryOptions = {
  query?: string | undefined;
  status?: KnowledgeMemoryStatus | KnowledgeMemoryStatus[] | undefined;
  kind?: KnowledgeMemoryKind | undefined;
  scope?: string | undefined;
  limit?: number | undefined;
  /** Agent-only typed read layers; see WorkspaceMemorySearchInput.agentScope. */
  agentScope?: MemoryAgentScope | undefined;
};

export async function createKnowledgeMemory(
  db: Database,
  input: CreateKnowledgeMemoryInput,
): Promise<KnowledgeMemory> {
  const text = requireDbString(input.text, "knowledge memory text");
  const scope = cleanDbString(input.scope) ?? "workspace";
  return await withRlsContext(
    db,
    { accountId: input.accountId, workspaceId: input.workspaceId },
    async (scopedDb) => {
      const [row] = await scopedDb
        .insert(schema.knowledgeMemories)
        .values(
          withLosslessContentWriteVersion(
            {
              accountId: input.accountId,
              workspaceId: input.workspaceId,
              status: input.status ?? "proposed",
              kind: input.kind ?? "semantic",
              scope,
              text,
              textHash: hashMemoryText(text),
              sourceRefs: input.sourceRefs ?? [],
              confidence: confidenceToStorage(input.confidence ?? 0.5),
              metadata: input.metadata ?? {},
              createdBySessionId: input.createdBySessionId ?? null,
            },
            "text",
            "textCodecVersion",
          ),
        )
        .returning();
      if (!row) {
        throw new Error("Failed to create knowledge memory");
      }
      return mapKnowledgeMemory(row);
    },
  );
}

export async function updateKnowledgeMemory(
  db: Database,
  workspaceId: string,
  memoryId: string,
  input: UpdateKnowledgeMemoryInput,
  embedder?: MemoryEmbedder,
): Promise<KnowledgeMemory> {
  const reviewStatus = input.status === "approved" || input.status === "rejected";
  const scope =
    input.scope !== undefined ? requireDbString(input.scope, "knowledge memory scope") : undefined;
  const reviewedBy =
    input.reviewedBy === null
      ? null
      : input.reviewedBy !== undefined
        ? requireDbString(input.reviewedBy, "knowledge memory reviewer")
        : undefined;

  // A text edit is a human audit action: it bypasses the dedup/cap gates (an
  // authorized curator's edit is intentional), preserves exact text, recomputes
  // text_hash, and re-embeds fail-soft so the row stays coherent.
  type MemoryTextUpdate = {
    text: string;
    textHash: string;
    embedding: number[] | null;
    embeddingModel: string | null;
    updateEmbedding: boolean;
  };
  const embedForMemoryUpdate = async (
    exactText: string,
  ): Promise<{ embedding: number[] | null; embeddingModel: string | null }> => {
    let embedding: number[] | null = null;
    let embeddingModel: string | null = null;
    if (embedder) {
      try {
        const [vector] = await embedder.embedMany([exactText]);
        if (vector && vector.length > 0) {
          embedding = vector;
          embeddingModel = embedder.model;
        }
      } catch {
        console.warn("workspace memory edit: embedding failed; storing keyword-only", {
          errorClass: "MemoryEmbeddingOperationError",
          errorCode: "memory_edit_embedding_failed",
          origin: "db",
        });
      }
    }
    return { embedding, embeddingModel };
  };

  let textUpdate: MemoryTextUpdate | undefined;
  if (input.text !== undefined) {
    const exactText = memoryTextForStorage(input.text);
    if (normalizeMemoryText(exactText).length === 0) {
      throw new Error("Memory text is empty; nothing to save.");
    }
    if (isMemoryTextTooLong(exactText)) {
      throw new Error(
        `Memory text is too long (${exactText.length} chars; max ${MEMORY_TEXT_MAX_CHARS}).`,
      );
    }
    const { embedding, embeddingModel } = await embedForMemoryUpdate(exactText);
    textUpdate = {
      text: exactText,
      textHash: hashMemoryText(exactText),
      embedding,
      embeddingModel,
      updateEmbedding: true,
    };
  }

  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [existing] = await scopedDb
      .select({
        id: schema.knowledgeMemories.id,
        status: schema.knowledgeMemories.status,
        text: schema.knowledgeMemories.text,
        textCodecVersion: schema.knowledgeMemories.textCodecVersion,
        textHash: schema.knowledgeMemories.textHash,
        embedding: schema.knowledgeMemories.embedding,
      })
      .from(schema.knowledgeMemories)
      .where(
        and(
          eq(schema.knowledgeMemories.workspaceId, workspaceId),
          eq(schema.knowledgeMemories.id, memoryId),
        ),
      )
      .limit(1);
    if (!existing) {
      throw new Error(`Knowledge memory not found: ${memoryId}`);
    }
    const existingText = fromPostgresLosslessText(existing.text, existing.textCodecVersion);
    const nextStatus = (input.status ?? existing.status) as KnowledgeMemoryStatus;
    const wasVisible = agentVisibleMemoryStatuses.includes(
      existing.status as (typeof agentVisibleMemoryStatuses)[number],
    );
    const willBeVisible = agentVisibleMemoryStatuses.includes(
      nextStatus as (typeof agentVisibleMemoryStatuses)[number],
    );
    if (willBeVisible) {
      const [{ visibleCount } = { visibleCount: 0 }] = await scopedDb
        .select({
          visibleCount: sql<number>`count(*)::int`,
        })
        .from(schema.knowledgeMemories)
        .where(
          and(
            eq(schema.knowledgeMemories.workspaceId, workspaceId),
            inArray(schema.knowledgeMemories.status, agentVisibleMemoryStatuses),
            ne(schema.knowledgeMemories.id, memoryId),
          ),
        );
      if (Number(visibleCount) >= MEMORY_VISIBLE_RECORD_CAP) {
        throw new Error(
          `Workspace's visible memory is full (${MEMORY_VISIBLE_RECORD_CAP} visible records). Correct or supersede stale memories before adding new ones.`,
        );
      }
    }
    if (!wasVisible && willBeVisible && textUpdate === undefined) {
      const exactText = memoryTextForStorage(existingText);
      if (normalizeMemoryText(exactText).length === 0) {
        throw new Error("Memory text is empty; nothing to save.");
      }
      if (isMemoryTextTooLong(exactText)) {
        throw new Error(
          `Memory text is too long (${exactText.length} chars; max ${MEMORY_TEXT_MAX_CHARS}).`,
        );
      }
      const textChanged = exactText !== existingText;
      const missingEmbedding = existing.embedding == null;
      const { embedding, embeddingModel } =
        textChanged || missingEmbedding
          ? await embedForMemoryUpdate(exactText)
          : { embedding: null, embeddingModel: null };
      textUpdate = {
        text: exactText,
        textHash: hashMemoryText(exactText),
        embedding,
        embeddingModel,
        updateEmbedding: textChanged || missingEmbedding,
      };
    }
    const nextTextHash = textUpdate?.textHash ?? existing.textHash;
    if (!wasVisible && willBeVisible && nextTextHash) {
      const duplicate = await findVisibleMemoryByTextHash(
        scopedDb,
        workspaceId,
        nextTextHash,
        memoryId,
      );
      if (duplicate) {
        throw new Error(visibleTextHashConflictMessage(duplicate));
      }
    }
    let row: typeof schema.knowledgeMemories.$inferSelect | undefined;
    try {
      const rows = await scopedDb.transaction(
        async (tx) =>
          await tx
            .update(schema.knowledgeMemories)
            .set({
              ...(input.status !== undefined ? { status: input.status } : {}),
              ...(input.kind !== undefined ? { kind: input.kind } : {}),
              ...(scope !== undefined ? { scope } : {}),
              ...(textUpdate !== undefined
                ? {
                    text: textUpdate.text,
                    textCodecVersion: LOSSLESS_CONTENT_CODEC_VERSION,
                    textHash: textUpdate.textHash,
                    ...(textUpdate.updateEmbedding
                      ? {
                          embedding: textUpdate.embedding,
                          embeddingModel: textUpdate.embeddingModel,
                        }
                      : {}),
                  }
                : {}),
              ...(input.sourceRefs !== undefined ? { sourceRefs: input.sourceRefs } : {}),
              ...(input.confidence !== undefined
                ? { confidence: confidenceToStorage(input.confidence) }
                : {}),
              ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
              ...(input.pinned !== undefined ? { pinned: input.pinned } : {}),
              // Re-proposing clears review metadata; an explicit reviewedBy in the same
              // update still wins via the later spread.
              ...(input.status === "proposed" ? { reviewedBy: null, reviewedAt: null } : {}),
              ...(reviewedBy !== undefined ? { reviewedBy } : {}),
              ...(reviewStatus ? { reviewedAt: new Date() } : {}),
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(schema.knowledgeMemories.workspaceId, workspaceId),
                eq(schema.knowledgeMemories.id, memoryId),
              ),
            )
            .returning(),
      );
      row = rows[0];
    } catch (error) {
      if (!isVisibleTextHashUniqueViolation(error) || !nextTextHash) {
        throw error;
      }
      const duplicate = await findVisibleMemoryByTextHash(
        scopedDb,
        workspaceId,
        nextTextHash,
        memoryId,
      );
      throw new Error(visibleTextHashConflictMessage(duplicate), {
        cause: error,
      });
    }
    if (!row) {
      throw new Error(`Knowledge memory not found: ${memoryId}`);
    }
    return mapKnowledgeMemory(row);
  });
}

export async function getKnowledgeMemory(
  db: Database,
  workspaceId: string,
  memoryId: string,
): Promise<KnowledgeMemory | null> {
  return await withWorkspaceRls(db, workspaceId, async (scopedDb) => {
    const [row] = await scopedDb
      .select()
      .from(schema.knowledgeMemories)
      .where(
        and(
          eq(schema.knowledgeMemories.workspaceId, workspaceId),
          eq(schema.knowledgeMemories.id, memoryId),
        ),
      )
      .limit(1);
    return row ? mapKnowledgeMemory(row) : null;
  });
}

export async function listKnowledgeMemories(
  db: Database,
  workspaceId: string,
  options: ListKnowledgeMemoryOptions = {},
): Promise<KnowledgeMemory[]> {
  const readScopes = memoryAgentReadScopes(options.agentScope);
  if (readScopes && readScopes.length === 0) return [];
  return await withWorkspaceRls(db, workspaceId, (scopedDb) =>
    withMemoryScopeRlsContext(scopedDb, readScopes, async () => {
      const conditions: SQL[] = [eq(schema.knowledgeMemories.workspaceId, workspaceId)];
      if (readScopes) conditions.push(memoryScopeVisibilityFilter(readScopes));
      if (options.status) {
        conditions.push(
          Array.isArray(options.status)
            ? inArray(schema.knowledgeMemories.status, options.status)
            : eq(schema.knowledgeMemories.status, options.status),
        );
      }
      if (options.kind) {
        conditions.push(eq(schema.knowledgeMemories.kind, options.kind));
      }
      const scope = cleanDbString(options.scope);
      if (scope) {
        conditions.push(eq(schema.knowledgeMemories.scope, scope));
      }
      const query = cleanDbString(options.query);
      if (query) {
        conditions.push(
          sql`to_tsvector('simple', ${schema.knowledgeMemories.text}) @@ plainto_tsquery('simple', ${query})`,
        );
      }
      const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
      const rows = await scopedDb
        .select()
        .from(schema.knowledgeMemories)
        .where(and(...conditions))
        .orderBy(desc(schema.knowledgeMemories.updatedAt))
        .limit(limit);
      return rows.map(mapKnowledgeMemory);
    }),
  );
}
