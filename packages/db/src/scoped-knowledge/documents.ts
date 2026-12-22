import type {
  KnowledgeDocumentVersionRecord,
  KnowledgeLifecycleEventType,
  KnowledgeLifecycleState,
  KnowledgeSourceObjectRecord,
  ScopedKnowledgeScope,
} from "@opengeni/contracts";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import {
  type KnowledgeWriteContext,
  ScopedKnowledgeConflictError,
  ScopedKnowledgeGenerationConflictError,
  ScopedKnowledgeInvalidOperationError,
  ScopedKnowledgeNotFoundError,
  type VersionRow,
  actorColumns,
  boundedText,
  normalizedStableKey,
  scopedKnowledgeInputHash,
  sha256,
  translatePersistenceError,
  validateScope,
  withKnowledgeWriteRls,
} from "./context";
import { lockConvergentKnowledgeOperation, recordConvergentKnowledgeOperation } from "./operations";
import { objectFromRow, scopeFromRow, versionFromRow } from "./rows";

type KnowledgeDocumentObservationMetadata = {
  title: string;
  sourceUri: string;
  sourceVersion: string;
  sourceUpdatedAt: Date | null;
};

async function lockActiveKnowledgeDocumentAuthority(
  scopedDb: Database,
  input: {
    accountId: string;
    sourceId: string;
    expectedSourceLifecycleGeneration: number;
    objectId: string;
    expectedObjectLifecycleGeneration: number;
  },
): Promise<{ currentVersionId: string | null; externalObjectId: string }> {
  await scopedDb.execute(sql`
    SELECT knowledge_source_sync_lock_authority(
      ${input.accountId}::uuid,
      ${input.sourceId}::uuid,
      ${input.objectId}::uuid
    )
  `);
  const [[source], [object]] = await Promise.all([
    scopedDb
      .select({
        lifecycleState: schema.knowledgeSources.lifecycleState,
        lifecycleGeneration: schema.knowledgeSources.lifecycleGeneration,
      })
      .from(schema.knowledgeSources)
      .where(eq(schema.knowledgeSources.id, input.sourceId))
      .limit(1),
    scopedDb
      .select({
        sourceId: schema.knowledgeSourceObjects.sourceId,
        lifecycleState: schema.knowledgeSourceObjects.lifecycleState,
        lifecycleGeneration: schema.knowledgeSourceObjects.lifecycleGeneration,
        currentVersionId: schema.knowledgeSourceObjects.currentVersionId,
        externalObjectId: schema.knowledgeSourceObjects.externalObjectId,
      })
      .from(schema.knowledgeSourceObjects)
      .where(eq(schema.knowledgeSourceObjects.id, input.objectId))
      .limit(1),
  ]);
  if (
    !source ||
    !object ||
    source.lifecycleState !== "active" ||
    source.lifecycleGeneration !== input.expectedSourceLifecycleGeneration ||
    object.sourceId !== input.sourceId ||
    object.lifecycleState !== "active" ||
    object.lifecycleGeneration !== input.expectedObjectLifecycleGeneration
  ) {
    throw new ScopedKnowledgeGenerationConflictError(
      "Knowledge document metadata authority is no longer active",
    );
  }
  return { currentVersionId: object.currentVersionId, externalObjectId: object.externalObjectId };
}

async function convergeKnowledgeDocumentObservationMetadata(
  scopedDb: Database,
  input: {
    accountId: string;
    workspaceId: string;
    documentId: string;
    metadata: KnowledgeDocumentObservationMetadata;
  },
): Promise<void> {
  const updatedAt = new Date();
  const chunkProvenanceMetadata = JSON.stringify({
    documentTitle: input.metadata.title,
    sourceUri: input.metadata.sourceUri,
    sourceTitle: input.metadata.title,
    sourceUpdatedAt: input.metadata.sourceUpdatedAt?.toISOString() ?? null,
    sourceVersion: input.metadata.sourceVersion,
  });
  const [updated] = await scopedDb
    .update(schema.documents)
    .set({
      title: input.metadata.title,
      sourceUri: input.metadata.sourceUri,
      sourceTitle: input.metadata.title,
      sourceVersion: input.metadata.sourceVersion,
      sourceUpdatedAt: input.metadata.sourceUpdatedAt,
      updatedAt,
    })
    .where(
      and(
        eq(schema.documents.accountId, input.accountId),
        eq(schema.documents.workspaceId, input.workspaceId),
        eq(schema.documents.id, input.documentId),
      ),
    )
    .returning({ id: schema.documents.id });
  if (!updated) throw new ScopedKnowledgeNotFoundError("Knowledge document was not found");

  await scopedDb
    .update(schema.documentChunks)
    .set({
      metadata: sql<Record<string, unknown>>`${schema.documentChunks.metadata} ||
        ${chunkProvenanceMetadata}::jsonb`,
    })
    .where(
      and(
        eq(schema.documentChunks.accountId, input.accountId),
        eq(schema.documentChunks.workspaceId, input.workspaceId),
        eq(schema.documentChunks.documentId, input.documentId),
      ),
    );
}

export async function upsertKnowledgeSourceObject(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    sourceId: string;
    externalObjectId: string;
    documentId?: string | null;
  },
): Promise<KnowledgeSourceObjectRecord> {
  const externalObjectId = boundedText(input.externalObjectId, "externalObjectId", 1024);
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
        const [source] = await scopedDb
          .select()
          .from(schema.knowledgeSources)
          .where(eq(schema.knowledgeSources.id, input.sourceId))
          .limit(1);
        if (!source) throw new ScopedKnowledgeNotFoundError("Knowledge source was not found");
        const sourceScope = scopeFromRow(source);
        validateScope(sourceScope, input.workspaceId, input.actor.initiatingHumanSubjectId);
        const inputHash = scopedKnowledgeInputHash({
          sourceId: input.sourceId,
          scope: sourceScope,
          externalObjectId,
          documentId: input.documentId ?? null,
          actor: input.actor,
        });
        const receiptResultId = await lockConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          operationKind: "source_object",
          operationNamespace: input.sourceId,
          operationId: input.operationId,
          inputHash,
        });
        if (receiptResultId) {
          const [replayed] = await scopedDb
            .select()
            .from(schema.knowledgeSourceObjects)
            .where(eq(schema.knowledgeSourceObjects.id, receiptResultId))
            .limit(1);
          if (!replayed) {
            throw new ScopedKnowledgeInvalidOperationError(
              "Knowledge source-object operation receipt has no visible result",
            );
          }
          return objectFromRow(replayed);
        }
        const [created] = await scopedDb
          .insert(schema.knowledgeSourceObjects)
          .values({
            accountId: input.accountId,
            scopeKind: source.scopeKind,
            scopeWorkspaceId: source.scopeWorkspaceId,
            scopeSubjectId: source.scopeSubjectId,
            scopeKey: source.scopeKey,
            sourceId: input.sourceId,
            externalObjectId,
            documentId: input.documentId ?? null,
            operationId: input.operationId,
            inputHash,
            ...actorColumns(input.actor),
          })
          .onConflictDoNothing()
          .returning();
        if (created) {
          await recordConvergentKnowledgeOperation(scopedDb, {
            accountId: input.accountId,
            scope: sourceScope,
            operationKind: "source_object",
            operationNamespace: input.sourceId,
            operationId: input.operationId,
            inputHash,
            resultId: created.id,
            actor: input.actor,
          });
          return objectFromRow(created);
        }
        const [operation, natural] = await Promise.all([
          scopedDb
            .select()
            .from(schema.knowledgeSourceObjects)
            .where(
              and(
                eq(schema.knowledgeSourceObjects.sourceId, input.sourceId),
                eq(schema.knowledgeSourceObjects.operationId, input.operationId),
              ),
            )
            .limit(1),
          scopedDb
            .select()
            .from(schema.knowledgeSourceObjects)
            .where(
              and(
                eq(schema.knowledgeSourceObjects.sourceId, input.sourceId),
                eq(schema.knowledgeSourceObjects.externalObjectId, externalObjectId),
              ),
            )
            .limit(1),
        ]);
        const operationRow = operation[0];
        if (operationRow) {
          if (operationRow.inputHash !== inputHash) {
            throw new ScopedKnowledgeConflictError(
              "Source-object operation id was replayed with different input",
            );
          }
          await recordConvergentKnowledgeOperation(scopedDb, {
            accountId: input.accountId,
            scope: sourceScope,
            operationKind: "source_object",
            operationNamespace: input.sourceId,
            operationId: input.operationId,
            inputHash,
            resultId: operationRow.id,
            actor: input.actor,
          });
          return objectFromRow(operationRow);
        }
        const naturalRow = natural[0];
        if (!naturalRow || naturalRow.documentId !== (input.documentId ?? null)) {
          throw new ScopedKnowledgeConflictError(
            "Source-object external identity is already bound to different immutable metadata",
          );
        }
        if (naturalRow.lifecycleState !== "active") {
          throw new ScopedKnowledgeInvalidOperationError(
            "Ordinary source-object upsert cannot resurrect a tombstone",
          );
        }
        await recordConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          scope: sourceScope,
          operationKind: "source_object",
          operationNamespace: input.sourceId,
          operationId: input.operationId,
          inputHash,
          resultId: naturalRow.id,
          actor: input.actor,
        });
        return objectFromRow(naturalRow);
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge source-object upsert conflicted");
      }
    },
  );
}

export async function appendKnowledgeDocumentVersion(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    objectId: string;
    expectedSourceLifecycleGeneration: number;
    expectedObjectLifecycleGeneration: number;
    expectedVersionGeneration: number;
    externalVersionId: string;
    contentSha256: string;
    ingestionKey: string;
    sourceCursor?: string | null;
    sourceMetadata?: Record<string, unknown> | undefined;
    sourceCreatedAt?: string | null;
    sourceUpdatedAt?: string | null;
    aclVersionId: string;
    aclGeneration: number;
    documentId?: string | null;
    fileId?: string | null;
    locationMetadata?: Record<string, unknown> | undefined;
    documentObservationMetadata?: {
      title: string;
      sourceUri: string;
      sourceVersion: string;
      sourceUpdatedAt: string | null;
    };
    reasonCode: string;
  },
): Promise<KnowledgeDocumentVersionRecord> {
  const externalVersionId = boundedText(input.externalVersionId, "externalVersionId", 1024);
  const contentSha256 = sha256(input.contentSha256, "contentSha256");
  const ingestionKey = boundedText(input.ingestionKey, "ingestionKey", 512);
  const sourceCursor =
    input.sourceCursor == null ? null : boundedText(input.sourceCursor, "sourceCursor", 4096);
  const reasonCode = normalizedStableKey(input.reasonCode, "reasonCode", 128);
  const documentObservationMetadata = input.documentObservationMetadata
    ? {
        title: boundedText(input.documentObservationMetadata.title, "title", 1000),
        sourceUri: boundedText(input.documentObservationMetadata.sourceUri, "sourceUri", 4096),
        sourceVersion: boundedText(
          input.documentObservationMetadata.sourceVersion,
          "sourceVersion",
          1024,
        ),
        sourceUpdatedAt: input.documentObservationMetadata.sourceUpdatedAt,
      }
    : null;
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
        const [object] = await scopedDb
          .select()
          .from(schema.knowledgeSourceObjects)
          .where(eq(schema.knowledgeSourceObjects.id, input.objectId))
          .limit(1);
        if (!object)
          throw new ScopedKnowledgeNotFoundError("Knowledge source object was not found");
        const objectScope = scopeFromRow(object);
        validateScope(objectScope, input.workspaceId, input.actor.initiatingHumanSubjectId);
        const inputHash = scopedKnowledgeInputHash({
          objectId: input.objectId,
          expectedSourceLifecycleGeneration: input.expectedSourceLifecycleGeneration,
          expectedObjectLifecycleGeneration: input.expectedObjectLifecycleGeneration,
          expectedVersionGeneration: input.expectedVersionGeneration,
          externalVersionId,
          contentSha256,
          ingestionKey,
          sourceCursor,
          sourceMetadata: input.sourceMetadata ?? {},
          sourceCreatedAt: input.sourceCreatedAt ?? null,
          sourceUpdatedAt: input.sourceUpdatedAt ?? null,
          aclVersionId: input.aclVersionId,
          aclGeneration: input.aclGeneration,
          documentId: input.documentId ?? null,
          fileId: input.fileId ?? null,
          locationMetadata: input.locationMetadata ?? {},
          documentObservationMetadata,
          // Kept in the hash so earlier operations replay unchanged.
          syncObservation: null,
          reasonCode,
          actor: input.actor,
        });
        const convergeDocumentObservation = async (version: VersionRow): Promise<void> => {
          if (!documentObservationMetadata) return;
          if (!version.documentId || version.documentId !== (input.documentId ?? null)) {
            throw new ScopedKnowledgeConflictError(
              "Knowledge document observation metadata has no matching document",
            );
          }
          const liveObject = await lockActiveKnowledgeDocumentAuthority(scopedDb, {
            accountId: input.accountId,
            sourceId: object.sourceId,
            expectedSourceLifecycleGeneration: input.expectedSourceLifecycleGeneration,
            objectId: input.objectId,
            expectedObjectLifecycleGeneration: input.expectedObjectLifecycleGeneration,
          });
          if (version.sourceId !== object.sourceId || liveObject.currentVersionId !== version.id) {
            throw new ScopedKnowledgeGenerationConflictError(
              "Knowledge document metadata observation is no longer current",
            );
          }
          await convergeKnowledgeDocumentObservationMetadata(scopedDb, {
            accountId: input.accountId,
            workspaceId: input.workspaceId,
            documentId: version.documentId,
            metadata: {
              title: documentObservationMetadata.title,
              sourceUri: documentObservationMetadata.sourceUri,
              sourceVersion: documentObservationMetadata.sourceVersion,
              sourceUpdatedAt: documentObservationMetadata.sourceUpdatedAt
                ? new Date(documentObservationMetadata.sourceUpdatedAt)
                : null,
            },
          });
        };
        const receiptResultId = await lockConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          operationKind: "document_version",
          operationNamespace: input.objectId,
          operationId: input.operationId,
          inputHash,
        });
        if (receiptResultId) {
          const [replayed] = await scopedDb
            .select()
            .from(schema.knowledgeDocumentVersions)
            .where(eq(schema.knowledgeDocumentVersions.id, receiptResultId))
            .limit(1);
          if (!replayed) {
            throw new ScopedKnowledgeInvalidOperationError(
              "Knowledge document-version operation receipt has no visible result",
            );
          }
          await convergeDocumentObservation(replayed);
          return versionFromRow(replayed);
        }
        const existingRows = await scopedDb
          .select()
          .from(schema.knowledgeDocumentVersions)
          .where(
            and(
              eq(schema.knowledgeDocumentVersions.objectId, input.objectId),
              sql`(
                ${schema.knowledgeDocumentVersions.operationId} = ${input.operationId}
                OR ${schema.knowledgeDocumentVersions.ingestionKey} = ${ingestionKey}
              )`,
            ),
          )
          .limit(3);
        const existing = existingRows[0];
        if (existing) {
          if (
            existingRows.some((row) => row.id !== existing.id) ||
            existing.inputHash !== inputHash
          ) {
            throw new ScopedKnowledgeConflictError(
              "Document-version key was replayed with different immutable input",
            );
          }
          await recordConvergentKnowledgeOperation(scopedDb, {
            accountId: input.accountId,
            scope: objectScope,
            operationKind: "document_version",
            operationNamespace: input.objectId,
            operationId: input.operationId,
            inputHash,
            resultId: existing.id,
            actor: input.actor,
          });
          await convergeDocumentObservation(existing);
          return versionFromRow(existing);
        }
        const [source, acl] = await Promise.all([
          scopedDb
            .select()
            .from(schema.knowledgeSources)
            .where(eq(schema.knowledgeSources.id, object.sourceId))
            .limit(1),
          scopedDb
            .select()
            .from(schema.knowledgeSourceAclVersions)
            .where(
              and(
                eq(schema.knowledgeSourceAclVersions.id, input.aclVersionId),
                eq(schema.knowledgeSourceAclVersions.sourceId, object.sourceId),
                eq(schema.knowledgeSourceAclVersions.generation, input.aclGeneration),
              ),
            )
            .limit(1),
        ]);
        const sourceRow = source[0];
        if (!sourceRow || !acl[0]) {
          throw new ScopedKnowledgeNotFoundError("Knowledge source or ACL version was not found");
        }
        if (
          object.lifecycleState !== "active" ||
          object.lifecycleGeneration !== input.expectedObjectLifecycleGeneration ||
          object.versionGeneration !== input.expectedVersionGeneration ||
          sourceRow.lifecycleState !== "active" ||
          sourceRow.lifecycleGeneration !== input.expectedSourceLifecycleGeneration ||
          sourceRow.currentAclGeneration !== input.aclGeneration
        ) {
          throw new ScopedKnowledgeGenerationConflictError(
            "Knowledge object/source lifecycle, version, or ACL generation changed",
          );
        }
        const [created] = await scopedDb
          .insert(schema.knowledgeDocumentVersions)
          .values({
            accountId: input.accountId,
            scopeKind: object.scopeKind,
            scopeWorkspaceId: object.scopeWorkspaceId,
            scopeSubjectId: object.scopeSubjectId,
            scopeKey: object.scopeKey,
            sourceId: object.sourceId,
            objectId: object.id,
            versionGeneration: input.expectedVersionGeneration + 1,
            externalVersionId,
            contentSha256,
            ingestionKey,
            sourceCursor,
            sourceMetadata: input.sourceMetadata ?? {},
            sourceCreatedAt: input.sourceCreatedAt ? new Date(input.sourceCreatedAt) : null,
            sourceUpdatedAt: input.sourceUpdatedAt ? new Date(input.sourceUpdatedAt) : null,
            aclVersionId: input.aclVersionId,
            aclGeneration: input.aclGeneration,
            documentId: input.documentId ?? null,
            fileId: input.fileId ?? null,
            locationMetadata: input.locationMetadata ?? {},
            operationId: input.operationId,
            inputHash,
            ...actorColumns(input.actor),
          })
          .onConflictDoNothing()
          .returning();
        if (!created) {
          const [converged] = await scopedDb
            .select()
            .from(schema.knowledgeDocumentVersions)
            .where(
              and(
                eq(schema.knowledgeDocumentVersions.objectId, input.objectId),
                sql`(
                  ${schema.knowledgeDocumentVersions.operationId} = ${input.operationId}
                  OR ${schema.knowledgeDocumentVersions.ingestionKey} = ${ingestionKey}
                )`,
              ),
            )
            .limit(1);
          if (converged?.inputHash === inputHash) {
            await recordConvergentKnowledgeOperation(scopedDb, {
              accountId: input.accountId,
              scope: objectScope,
              operationKind: "document_version",
              operationNamespace: input.objectId,
              operationId: input.operationId,
              inputHash,
              resultId: converged.id,
              actor: input.actor,
            });
            await convergeDocumentObservation(converged);
            return versionFromRow(converged);
          }
          throw new ScopedKnowledgeGenerationConflictError(
            "Another document version already advanced this object generation",
          );
        }
        await scopedDb.execute(sql`
          SELECT scoped_knowledge_advance_object_version(
            ${input.accountId}::uuid,
            ${input.objectId}::uuid,
            ${input.expectedObjectLifecycleGeneration}::bigint,
            ${input.expectedVersionGeneration}::bigint,
            ${created.id}::uuid,
            ${input.operationId},
            ${inputHash},
            ${reasonCode},
            ${input.actor.kind},
            ${input.actor.subjectId},
            ${input.actor.initiatingHumanSubjectId}
          )
        `);
        await convergeDocumentObservation(created);
        if (object.currentVersionId) {
          const [previousVersion] = await scopedDb
            .select({ documentId: schema.knowledgeDocumentVersions.documentId })
            .from(schema.knowledgeDocumentVersions)
            .where(eq(schema.knowledgeDocumentVersions.id, object.currentVersionId))
            .limit(1);
          if (previousVersion?.documentId) {
            const retiredAt = new Date();
            await scopedDb
              .update(schema.documents)
              .set({ agentAccess: false, updatedAt: retiredAt })
              .where(eq(schema.documents.id, previousVersion.documentId));
            if (previousVersion.documentId !== created.documentId) {
              await scopedDb
                .update(schema.documents)
                .set({ chunkCount: 0, updatedAt: retiredAt })
                .where(eq(schema.documents.id, previousVersion.documentId));
              await scopedDb
                .delete(schema.documentChunks)
                .where(eq(schema.documentChunks.documentId, previousVersion.documentId));
            }
          }
        }
        await recordConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          scope: objectScope,
          operationKind: "document_version",
          operationNamespace: input.objectId,
          operationId: input.operationId,
          inputHash,
          resultId: created.id,
          actor: input.actor,
        });
        return versionFromRow(created);
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge document-version append conflicted");
      }
    },
  );
}

export async function recordKnowledgeLifecycleEvent(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    targetKind: "provider" | "source" | "object";
    targetId: string;
    eventType: Extract<KnowledgeLifecycleEventType, "deleted" | "revoked" | "restored">;
    expectedGeneration: number;
    reasonCode: string;
  },
): Promise<{
  targetId: string;
  lifecycleState: KnowledgeLifecycleState;
  lifecycleGeneration: number;
  replayed: boolean;
}> {
  const reasonCode = normalizedStableKey(input.reasonCode, "reasonCode", 128);
  const inputHash = scopedKnowledgeInputHash({
    targetKind: input.targetKind,
    targetId: input.targetId,
    eventType: input.eventType,
    expectedGeneration: input.expectedGeneration,
    reasonCode,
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
        const rows = (await scopedDb.execute(sql`
          SELECT * FROM scoped_knowledge_apply_lifecycle(
            ${input.accountId}::uuid,
            ${input.targetKind},
            ${input.targetId}::uuid,
            ${input.eventType},
            ${input.expectedGeneration}::bigint,
            ${input.operationId},
            ${inputHash},
            ${reasonCode},
            ${input.actor.kind},
            ${input.actor.subjectId},
            ${input.actor.initiatingHumanSubjectId}
          )
        `)) as unknown as Array<{
          target_id: string;
          lifecycle_state: KnowledgeLifecycleState;
          lifecycle_generation: number | string;
          replayed: boolean;
        }>;
        const row = rows[0];
        if (!row) throw new Error("Knowledge lifecycle transition returned no row");
        if (
          (input.targetKind === "source" || input.targetKind === "object") &&
          input.eventType !== "restored"
        ) {
          const retiredAt = new Date();
          const versions = await scopedDb
            .select({ documentId: schema.knowledgeDocumentVersions.documentId })
            .from(schema.knowledgeDocumentVersions)
            .where(
              input.targetKind === "source"
                ? eq(schema.knowledgeDocumentVersions.sourceId, input.targetId)
                : eq(schema.knowledgeDocumentVersions.objectId, input.targetId),
            );
          const documentIds = versions.flatMap((version) =>
            version.documentId ? [version.documentId] : [],
          );
          if (documentIds.length > 0) {
            await scopedDb
              .update(schema.documents)
              .set({ agentAccess: false, chunkCount: 0, updatedAt: retiredAt })
              .where(inArray(schema.documents.id, documentIds));
            await scopedDb
              .delete(schema.documentChunks)
              .where(inArray(schema.documentChunks.documentId, documentIds));
          }
        }
        return {
          targetId: row.target_id,
          lifecycleState: row.lifecycle_state,
          lifecycleGeneration: Number(row.lifecycle_generation),
          replayed: row.replayed,
        };
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge lifecycle transition conflicted");
      }
    },
  );
}

export async function restoreKnowledgeSourceObject(
  db: Database,
  input: Omit<Parameters<typeof recordKnowledgeLifecycleEvent>[1], "targetKind" | "eventType">,
) {
  return await recordKnowledgeLifecycleEvent(db, {
    ...input,
    targetKind: "object",
    eventType: "restored",
  });
}
