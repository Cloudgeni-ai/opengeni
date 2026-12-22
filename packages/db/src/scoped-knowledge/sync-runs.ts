import type { KnowledgeSyncRunRecord, ScopedKnowledgeScope } from "@opengeni/contracts";
import { and, eq, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import {
  type KnowledgeWriteContext,
  ScopedKnowledgeConflictError,
  ScopedKnowledgeGenerationConflictError,
  ScopedKnowledgeInvalidOperationError,
  ScopedKnowledgeNotFoundError,
  actorColumns,
  boundedText,
  normalizedStableKey,
  scopedKnowledgeInputHash,
  translatePersistenceError,
  withKnowledgeAuthorityRls,
  withKnowledgeWriteRls,
} from "./context";
import { syncFromRow } from "./rows";

export async function beginKnowledgeSyncRun(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    sourceId: string;
    expectedSourceLifecycleGeneration: number;
    expectedSyncGeneration: number;
    inputCursor: string | null;
  },
): Promise<KnowledgeSyncRunRecord> {
  const inputCursor =
    input.inputCursor == null ? null : boundedText(input.inputCursor, "inputCursor", 4096);
  const inputHash = scopedKnowledgeInputHash({
    sourceId: input.sourceId,
    expectedSourceLifecycleGeneration: input.expectedSourceLifecycleGeneration,
    expectedSyncGeneration: input.expectedSyncGeneration,
    inputCursor,
    actor: input.actor,
  });
  const placeholderScope: ScopedKnowledgeScope = {
    kind: "workspace",
    workspaceId: input.workspaceId,
    subjectId: null,
  };
  return await withKnowledgeWriteRls(
    db,
    { ...input, scope: placeholderScope },
    async (scopedDb) => {
      try {
        const [existing] = await scopedDb
          .select()
          .from(schema.knowledgeSyncRuns)
          .where(
            and(
              eq(schema.knowledgeSyncRuns.sourceId, input.sourceId),
              eq(schema.knowledgeSyncRuns.operationId, input.operationId),
            ),
          )
          .limit(1);
        if (existing) {
          if (existing.inputHash !== inputHash) {
            throw new ScopedKnowledgeConflictError(
              "Sync operation id was replayed with different input",
            );
          }
          return syncFromRow(existing);
        }
        const [source] = await scopedDb
          .select()
          .from(schema.knowledgeSources)
          .where(eq(schema.knowledgeSources.id, input.sourceId))
          .limit(1);
        if (!source) throw new ScopedKnowledgeNotFoundError("Knowledge source was not found");
        if (
          source.lifecycleState !== "active" ||
          source.lifecycleGeneration !== input.expectedSourceLifecycleGeneration ||
          source.syncGeneration !== input.expectedSyncGeneration ||
          source.syncCursor !== inputCursor
        ) {
          throw new ScopedKnowledgeGenerationConflictError(
            "Knowledge source sync generation, cursor, or lifecycle changed",
          );
        }
        const [created] = await scopedDb
          .insert(schema.knowledgeSyncRuns)
          .values({
            accountId: input.accountId,
            scopeKind: source.scopeKind,
            scopeWorkspaceId: source.scopeWorkspaceId,
            scopeSubjectId: source.scopeSubjectId,
            scopeKey: source.scopeKey,
            sourceId: input.sourceId,
            inputSyncGeneration: input.expectedSyncGeneration,
            inputLifecycleGeneration: input.expectedSourceLifecycleGeneration,
            inputCursor,
            inputHash,
            operationId: input.operationId,
            ...actorColumns(input.actor),
          })
          .onConflictDoNothing()
          .returning();
        if (created) return syncFromRow(created);
        const [replayed] = await scopedDb
          .select()
          .from(schema.knowledgeSyncRuns)
          .where(
            and(
              eq(schema.knowledgeSyncRuns.sourceId, input.sourceId),
              eq(schema.knowledgeSyncRuns.operationId, input.operationId),
            ),
          )
          .limit(1);
        if (replayed?.inputHash === inputHash) return syncFromRow(replayed);
        throw new ScopedKnowledgeConflictError("Sync operation identity conflicted");
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge sync start conflicted");
      }
    },
  );
}

export async function completeKnowledgeSyncRun(
  db: Database,
  input: {
    accountId: string;
    workspaceId: string;
    initiatingSubjectId: string | null;
    runId: string;
    state: "succeeded" | "failed";
    outputCursor?: string | null;
    watermark?: string | null;
    metadata?: Record<string, unknown> | undefined;
    errorCode?: string | null;
    reasonCode: string;
  },
): Promise<KnowledgeSyncRunRecord> {
  const outputCursor =
    input.outputCursor == null ? null : boundedText(input.outputCursor, "outputCursor", 4096);
  const errorCode =
    input.errorCode == null ? null : normalizedStableKey(input.errorCode, "errorCode", 128);
  const reasonCode = normalizedStableKey(input.reasonCode, "reasonCode", 128);
  const metadata = input.metadata ?? {};
  if (input.state === "failed" && !errorCode) {
    throw new ScopedKnowledgeInvalidOperationError("A failed sync completion requires errorCode");
  }
  const completionHash = scopedKnowledgeInputHash({
    state: input.state,
    outputCursor: input.state === "succeeded" ? outputCursor : null,
    watermark: input.watermark ?? null,
    metadata,
    errorCode: input.state === "failed" ? errorCode : null,
    reasonCode,
  });
  return await withKnowledgeAuthorityRls(db, input, async (scopedDb) => {
    try {
      await scopedDb.execute(sql`
          SELECT * FROM scoped_knowledge_complete_sync(
            ${input.accountId}::uuid,
            ${input.runId}::uuid,
            ${input.state},
            ${input.state === "succeeded" ? outputCursor : null},
            ${input.watermark ?? null}::timestamptz,
            ${JSON.stringify(metadata)}::jsonb,
            ${input.state === "failed" ? errorCode : null},
            ${completionHash},
            ${reasonCode}
          )
        `);
      const [row] = await scopedDb
        .select()
        .from(schema.knowledgeSyncRuns)
        .where(
          and(
            eq(schema.knowledgeSyncRuns.accountId, input.accountId),
            eq(schema.knowledgeSyncRuns.id, input.runId),
          ),
        )
        .limit(1);
      if (!row) throw new Error("Knowledge sync completion returned no row");
      return syncFromRow(row);
    } catch (error) {
      if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
      translatePersistenceError(error, "Knowledge sync completion conflicted");
    }
  });
}
