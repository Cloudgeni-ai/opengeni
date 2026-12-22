import type {
  KnowledgeProviderRecord,
  KnowledgeSourceAclVersionRecord,
  KnowledgeSourceRecord,
  ScopedKnowledgeScope,
} from "@opengeni/contracts";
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
  scopeColumns,
  scopedKnowledgeInputHash,
  translatePersistenceError,
  withKnowledgeWriteRls,
} from "./context";
import { lockConvergentKnowledgeOperation, recordConvergentKnowledgeOperation } from "./operations";
import { aclFromRow, providerFromRow, sameScope, sourceFromRow } from "./rows";

export async function upsertKnowledgeProvider(
  db: Database,
  input: KnowledgeWriteContext & {
    providerKey: string;
    externalTenantId: string;
  },
): Promise<KnowledgeProviderRecord> {
  const providerKey = normalizedStableKey(input.providerKey, "providerKey", 96);
  const externalTenantId = boundedText(input.externalTenantId, "externalTenantId", 1024);
  const inputHash = scopedKnowledgeInputHash({
    scope: input.scope,
    providerKey,
    externalTenantId,
    actor: input.actor,
  });
  return await withKnowledgeWriteRls(db, input, async (scopedDb) => {
    try {
      const receiptResultId = await lockConvergentKnowledgeOperation(scopedDb, {
        accountId: input.accountId,
        operationKind: "provider",
        operationNamespace: "account",
        operationId: input.operationId,
        inputHash,
      });
      if (receiptResultId) {
        const [replayed] = await scopedDb
          .select()
          .from(schema.knowledgeProviders)
          .where(eq(schema.knowledgeProviders.id, receiptResultId))
          .limit(1);
        if (!replayed) {
          throw new ScopedKnowledgeInvalidOperationError(
            "Knowledge provider operation receipt has no visible result",
          );
        }
        return providerFromRow(replayed);
      }
      const [created] = await scopedDb
        .insert(schema.knowledgeProviders)
        .values({
          accountId: input.accountId,
          ...scopeColumns(input.scope),
          providerKey,
          externalTenantId,
          operationId: input.operationId,
          inputHash,
          ...actorColumns(input.actor),
        })
        .onConflictDoNothing()
        .returning();
      if (created) {
        await recordConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          scope: input.scope,
          operationKind: "provider",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
          resultId: created.id,
          actor: input.actor,
        });
        return providerFromRow(created);
      }
      const [operation, natural] = await Promise.all([
        scopedDb
          .select()
          .from(schema.knowledgeProviders)
          .where(
            and(
              eq(schema.knowledgeProviders.accountId, input.accountId),
              eq(schema.knowledgeProviders.operationId, input.operationId),
            ),
          )
          .limit(1),
        scopedDb
          .select()
          .from(schema.knowledgeProviders)
          .where(
            and(
              eq(schema.knowledgeProviders.accountId, input.accountId),
              eq(schema.knowledgeProviders.providerKey, providerKey),
              eq(schema.knowledgeProviders.externalTenantId, externalTenantId),
            ),
          )
          .limit(1),
      ]);
      const operationRow = operation[0];
      if (operationRow) {
        if (operationRow.inputHash !== inputHash) {
          throw new ScopedKnowledgeConflictError(
            "Provider operation id was replayed with different immutable input",
          );
        }
        await recordConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          scope: input.scope,
          operationKind: "provider",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
          resultId: operationRow.id,
          actor: input.actor,
        });
        return providerFromRow(operationRow);
      }
      const naturalRow = natural[0];
      if (!naturalRow || !sameScope(naturalRow, input.scope)) {
        throw new ScopedKnowledgeConflictError("Provider external identity is already bound");
      }
      if (naturalRow.lifecycleState !== "active") {
        throw new ScopedKnowledgeInvalidOperationError(
          "Ordinary provider upsert cannot resurrect a tombstone",
        );
      }
      await recordConvergentKnowledgeOperation(scopedDb, {
        accountId: input.accountId,
        scope: input.scope,
        operationKind: "provider",
        operationNamespace: "account",
        operationId: input.operationId,
        inputHash,
        resultId: naturalRow.id,
        actor: input.actor,
      });
      return providerFromRow(naturalRow);
    } catch (error) {
      if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
      translatePersistenceError(error, "Knowledge provider upsert conflicted");
    }
  });
}

export async function upsertKnowledgeSource(
  db: Database,
  input: KnowledgeWriteContext & {
    providerId: string;
    externalSourceId: string;
    sourceKind: string;
    sourceUri?: string | null;
  },
): Promise<KnowledgeSourceRecord> {
  const externalSourceId = boundedText(input.externalSourceId, "externalSourceId", 1024);
  const sourceKind = normalizedStableKey(input.sourceKind, "sourceKind", 96);
  const sourceUri =
    input.sourceUri == null ? null : boundedText(input.sourceUri, "sourceUri", 4096);
  const inputHash = scopedKnowledgeInputHash({
    scope: input.scope,
    providerId: input.providerId,
    externalSourceId,
    sourceKind,
    sourceUri,
    actor: input.actor,
  });
  return await withKnowledgeWriteRls(db, input, async (scopedDb) => {
    try {
      const receiptResultId = await lockConvergentKnowledgeOperation(scopedDb, {
        accountId: input.accountId,
        operationKind: "source",
        operationNamespace: "account",
        operationId: input.operationId,
        inputHash,
      });
      if (receiptResultId) {
        const [replayed] = await scopedDb
          .select()
          .from(schema.knowledgeSources)
          .where(eq(schema.knowledgeSources.id, receiptResultId))
          .limit(1);
        if (!replayed) {
          throw new ScopedKnowledgeInvalidOperationError(
            "Knowledge source operation receipt has no visible result",
          );
        }
        return sourceFromRow(replayed);
      }
      const [created] = await scopedDb
        .insert(schema.knowledgeSources)
        .values({
          accountId: input.accountId,
          ...scopeColumns(input.scope),
          providerId: input.providerId,
          externalSourceId,
          sourceKind,
          sourceUri,
          operationId: input.operationId,
          inputHash,
          ...actorColumns(input.actor),
        })
        .onConflictDoNothing()
        .returning();
      if (created) {
        await recordConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          scope: input.scope,
          operationKind: "source",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
          resultId: created.id,
          actor: input.actor,
        });
        return sourceFromRow(created);
      }
      const [operation, natural] = await Promise.all([
        scopedDb
          .select()
          .from(schema.knowledgeSources)
          .where(
            and(
              eq(schema.knowledgeSources.accountId, input.accountId),
              eq(schema.knowledgeSources.operationId, input.operationId),
            ),
          )
          .limit(1),
        scopedDb
          .select()
          .from(schema.knowledgeSources)
          .where(
            and(
              eq(schema.knowledgeSources.providerId, input.providerId),
              eq(schema.knowledgeSources.externalSourceId, externalSourceId),
            ),
          )
          .limit(1),
      ]);
      const operationRow = operation[0];
      if (operationRow) {
        if (operationRow.inputHash !== inputHash) {
          throw new ScopedKnowledgeConflictError(
            "Source operation id was replayed with different immutable input",
          );
        }
        await recordConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          scope: input.scope,
          operationKind: "source",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
          resultId: operationRow.id,
          actor: input.actor,
        });
        return sourceFromRow(operationRow);
      }
      const naturalRow = natural[0];
      if (
        !naturalRow ||
        !sameScope(naturalRow, input.scope) ||
        naturalRow.sourceKind !== sourceKind ||
        naturalRow.sourceUri !== sourceUri
      ) {
        throw new ScopedKnowledgeConflictError(
          "Source external identity is already bound to different immutable metadata",
        );
      }
      if (naturalRow.lifecycleState !== "active") {
        throw new ScopedKnowledgeInvalidOperationError(
          "Ordinary source upsert cannot resurrect a tombstone",
        );
      }
      await recordConvergentKnowledgeOperation(scopedDb, {
        accountId: input.accountId,
        scope: input.scope,
        operationKind: "source",
        operationNamespace: "account",
        operationId: input.operationId,
        inputHash,
        resultId: naturalRow.id,
        actor: input.actor,
      });
      return sourceFromRow(naturalRow);
    } catch (error) {
      if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
      translatePersistenceError(error, "Knowledge source upsert conflicted");
    }
  });
}

export async function appendKnowledgeSourceAclVersion(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    sourceId: string;
    audience: ScopedKnowledgeScope;
    expectedSourceLifecycleGeneration: number;
    expectedAclGeneration: number;
    aclVersion?: string | null;
    agentAccess: boolean;
    reasonCode: string;
  },
): Promise<KnowledgeSourceAclVersionRecord> {
  const aclVersion =
    input.aclVersion == null ? null : boundedText(input.aclVersion, "aclVersion", 512);
  const reasonCode = normalizedStableKey(input.reasonCode, "reasonCode", 128);
  const inputHash = scopedKnowledgeInputHash({
    sourceId: input.sourceId,
    audience: input.audience,
    expectedSourceLifecycleGeneration: input.expectedSourceLifecycleGeneration,
    expectedAclGeneration: input.expectedAclGeneration,
    aclVersion,
    agentAccess: input.agentAccess,
    reasonCode,
    actor: input.actor,
  });
  const aclHash = scopedKnowledgeInputHash({
    audience: input.audience,
    aclVersion,
    agentAccess: input.agentAccess,
  });
  return await withKnowledgeWriteRls(db, { ...input, scope: input.audience }, async (scopedDb) => {
    try {
      const [existing] = await scopedDb
        .select()
        .from(schema.knowledgeSourceAclVersions)
        .where(
          and(
            eq(schema.knowledgeSourceAclVersions.sourceId, input.sourceId),
            eq(schema.knowledgeSourceAclVersions.operationId, input.operationId),
          ),
        )
        .limit(1);
      if (existing) {
        if (existing.inputHash !== inputHash) {
          throw new ScopedKnowledgeConflictError(
            "ACL operation id was replayed with different input",
          );
        }
        return aclFromRow(existing);
      }
      const [source] = await scopedDb
        .select()
        .from(schema.knowledgeSources)
        .where(eq(schema.knowledgeSources.id, input.sourceId))
        .limit(1);
      if (!source) throw new ScopedKnowledgeNotFoundError("Knowledge source was not found");
      if (source.lifecycleState !== "active") {
        throw new ScopedKnowledgeInvalidOperationError(
          "Ordinary source-object upsert cannot write beneath a source tombstone",
        );
      }
      const [created] = await scopedDb
        .insert(schema.knowledgeSourceAclVersions)
        .values({
          accountId: input.accountId,
          ...scopeColumns(input.audience),
          sourceId: input.sourceId,
          sourceScopeKey: source.scopeKey,
          generation: input.expectedAclGeneration + 1,
          aclVersion,
          aclHash,
          agentAccess: input.agentAccess,
          operationId: input.operationId,
          inputHash,
          ...actorColumns(input.actor),
        })
        .onConflictDoNothing()
        .returning();
      if (!created) {
        const [replayed] = await scopedDb
          .select()
          .from(schema.knowledgeSourceAclVersions)
          .where(
            and(
              eq(schema.knowledgeSourceAclVersions.sourceId, input.sourceId),
              eq(schema.knowledgeSourceAclVersions.operationId, input.operationId),
            ),
          )
          .limit(1);
        if (replayed?.inputHash === inputHash) return aclFromRow(replayed);
        throw new ScopedKnowledgeGenerationConflictError(
          "Another ACL version already advanced this source generation",
        );
      }
      await scopedDb.execute(sql`
          SELECT scoped_knowledge_advance_source_acl(
            ${input.accountId}::uuid,
            ${input.sourceId}::uuid,
            ${input.expectedSourceLifecycleGeneration}::bigint,
            ${input.expectedAclGeneration}::bigint,
            ${created.id}::uuid,
            ${input.operationId},
            ${inputHash},
            ${reasonCode},
            ${input.actor.kind},
            ${input.actor.subjectId},
            ${input.actor.initiatingHumanSubjectId}
          )
        `);
      return aclFromRow(created);
    } catch (error) {
      if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
      translatePersistenceError(error, "Knowledge ACL append conflicted");
    }
  });
}
