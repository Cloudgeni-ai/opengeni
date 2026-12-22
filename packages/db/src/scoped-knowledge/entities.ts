import type { ScopedKnowledgeScope } from "@opengeni/contracts";
import { and, eq } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import {
  type KnowledgeWriteContext,
  ScopedKnowledgeConflictError,
  ScopedKnowledgeInvalidOperationError,
  ScopedKnowledgeNotFoundError,
  actorColumns,
  boundedText,
  iso,
  normalizeScopedKnowledgeKey,
  normalizedStableKey,
  scopeColumns,
  scopedKnowledgeInputHash,
  scopedKnowledgeScopeKey,
  translatePersistenceError,
  validateScope,
  withKnowledgeWriteRls,
} from "./context";
import { lockConvergentKnowledgeOperation, recordConvergentKnowledgeOperation } from "./operations";
import { scopeFromRow } from "./rows";

export async function upsertKnowledgeEntity(
  db: Database,
  input: KnowledgeWriteContext & {
    entityType: string;
    normalizedKey: string;
    displayName: string;
  },
): Promise<{
  id: string;
  accountId: string;
  scope: ScopedKnowledgeScope;
  entityType: string;
  normalizedKey: string;
  displayName: string;
  createdAt: string;
}> {
  const entityType = normalizedStableKey(input.entityType, "entityType", 96);
  const normalizedKey = boundedText(
    normalizeScopedKnowledgeKey(input.normalizedKey),
    "normalizedKey",
    512,
  );
  const displayName = boundedText(input.displayName, "displayName", 512);
  const inputHash = scopedKnowledgeInputHash({
    scope: input.scope,
    entityType,
    normalizedKey,
    displayName,
    actor: input.actor,
  });
  return await withKnowledgeWriteRls(db, input, async (scopedDb) => {
    try {
      const receiptResultId = await lockConvergentKnowledgeOperation(scopedDb, {
        accountId: input.accountId,
        operationKind: "entity",
        operationNamespace: "account",
        operationId: input.operationId,
        inputHash,
      });
      if (receiptResultId) {
        const [replayed] = await scopedDb
          .select()
          .from(schema.knowledgeEntities)
          .where(eq(schema.knowledgeEntities.id, receiptResultId))
          .limit(1);
        if (!replayed) {
          throw new ScopedKnowledgeInvalidOperationError(
            "Knowledge entity operation receipt has no visible result",
          );
        }
        return {
          id: replayed.id,
          accountId: replayed.accountId,
          scope: scopeFromRow(replayed),
          entityType: replayed.entityType,
          normalizedKey: replayed.normalizedKey,
          displayName: replayed.displayName,
          createdAt: iso(replayed.createdAt),
        };
      }
      const [created] = await scopedDb
        .insert(schema.knowledgeEntities)
        .values({
          accountId: input.accountId,
          ...scopeColumns(input.scope),
          entityType,
          normalizedKey,
          displayName,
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
          operationKind: "entity",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
          resultId: created.id,
          actor: input.actor,
        });
        return {
          id: created.id,
          accountId: created.accountId,
          scope: scopeFromRow(created),
          entityType: created.entityType,
          normalizedKey: created.normalizedKey,
          displayName: created.displayName,
          createdAt: iso(created.createdAt),
        };
      }
      const [operationRows, naturalRows] = await Promise.all([
        scopedDb
          .select()
          .from(schema.knowledgeEntities)
          .where(
            and(
              eq(schema.knowledgeEntities.accountId, input.accountId),
              eq(schema.knowledgeEntities.operationId, input.operationId),
            ),
          )
          .limit(1),
        scopedDb
          .select()
          .from(schema.knowledgeEntities)
          .where(
            and(
              eq(schema.knowledgeEntities.accountId, input.accountId),
              eq(schema.knowledgeEntities.scopeKey, scopedKnowledgeScopeKey(input.scope)),
              eq(schema.knowledgeEntities.entityType, entityType),
              eq(schema.knowledgeEntities.normalizedKey, normalizedKey),
            ),
          )
          .limit(1),
      ]);
      const operationRow = operationRows[0];
      if (operationRow && operationRow.inputHash !== inputHash) {
        throw new ScopedKnowledgeConflictError(
          "Entity operation id was replayed with different immutable input",
        );
      }
      const row = operationRow ?? naturalRows[0];
      if (!row || row.displayName !== displayName) {
        throw new ScopedKnowledgeConflictError(
          "Entity identity is already bound to different immutable metadata",
        );
      }
      await recordConvergentKnowledgeOperation(scopedDb, {
        accountId: input.accountId,
        scope: input.scope,
        operationKind: "entity",
        operationNamespace: "account",
        operationId: input.operationId,
        inputHash,
        resultId: row.id,
        actor: input.actor,
      });
      return {
        id: row.id,
        accountId: row.accountId,
        scope: scopeFromRow(row),
        entityType: row.entityType,
        normalizedKey: row.normalizedKey,
        displayName: row.displayName,
        createdAt: iso(row.createdAt),
      };
    } catch (error) {
      if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
      translatePersistenceError(error, "Knowledge entity upsert conflicted");
    }
  });
}

export async function attachKnowledgeEntityAlias(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & { entityId: string; alias: string },
): Promise<{ id: string; entityId: string; alias: string; normalizedAlias: string }> {
  const alias = boundedText(input.alias, "alias", 512);
  const normalizedAlias = boundedText(normalizeScopedKnowledgeKey(alias), "normalizedAlias", 512);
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
        const [entity] = await scopedDb
          .select()
          .from(schema.knowledgeEntities)
          .where(eq(schema.knowledgeEntities.id, input.entityId))
          .limit(1);
        if (!entity) throw new ScopedKnowledgeNotFoundError("Knowledge entity was not found");
        validateScope(
          scopeFromRow(entity),
          input.workspaceId,
          input.actor.initiatingHumanSubjectId,
        );
        const inputHash = scopedKnowledgeInputHash({
          entityId: input.entityId,
          alias,
          normalizedAlias,
          actor: input.actor,
        });
        const receiptResultId = await lockConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          operationKind: "entity_alias",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
        });
        if (receiptResultId) {
          const [replayed] = await scopedDb
            .select()
            .from(schema.knowledgeEntityAliases)
            .where(eq(schema.knowledgeEntityAliases.id, receiptResultId))
            .limit(1);
          if (!replayed) {
            throw new ScopedKnowledgeInvalidOperationError(
              "Knowledge entity-alias operation receipt has no visible result",
            );
          }
          return {
            id: replayed.id,
            entityId: replayed.entityId,
            alias: replayed.alias,
            normalizedAlias: replayed.normalizedAlias,
          };
        }
        const [created] = await scopedDb
          .insert(schema.knowledgeEntityAliases)
          .values({
            accountId: input.accountId,
            scopeKind: entity.scopeKind,
            scopeWorkspaceId: entity.scopeWorkspaceId,
            scopeSubjectId: entity.scopeSubjectId,
            scopeKey: entity.scopeKey,
            entityId: entity.id,
            entityType: entity.entityType,
            alias,
            normalizedAlias,
            operationId: input.operationId,
            inputHash,
            ...actorColumns(input.actor),
          })
          .onConflictDoNothing()
          .returning();
        if (created) {
          await recordConvergentKnowledgeOperation(scopedDb, {
            accountId: input.accountId,
            scope: scopeFromRow(entity),
            operationKind: "entity_alias",
            operationNamespace: "account",
            operationId: input.operationId,
            inputHash,
            resultId: created.id,
            actor: input.actor,
          });
          return {
            id: created.id,
            entityId: created.entityId,
            alias: created.alias,
            normalizedAlias: created.normalizedAlias,
          };
        }
        const [operationRow] = await scopedDb
          .select()
          .from(schema.knowledgeEntityAliases)
          .where(
            and(
              eq(schema.knowledgeEntityAliases.accountId, input.accountId),
              eq(schema.knowledgeEntityAliases.operationId, input.operationId),
            ),
          )
          .limit(1);
        if (operationRow) {
          if (
            operationRow.inputHash !== inputHash ||
            operationRow.scopeKind !== entity.scopeKind ||
            operationRow.scopeWorkspaceId !== entity.scopeWorkspaceId ||
            operationRow.scopeSubjectId !== entity.scopeSubjectId ||
            operationRow.scopeKey !== entity.scopeKey ||
            operationRow.entityId !== entity.id ||
            operationRow.entityType !== entity.entityType ||
            operationRow.alias !== alias ||
            operationRow.normalizedAlias !== normalizedAlias
          ) {
            throw new ScopedKnowledgeConflictError(
              "Entity-alias operation id was replayed with different immutable input",
            );
          }
          await recordConvergentKnowledgeOperation(scopedDb, {
            accountId: input.accountId,
            scope: scopeFromRow(entity),
            operationKind: "entity_alias",
            operationNamespace: "account",
            operationId: input.operationId,
            inputHash,
            resultId: operationRow.id,
            actor: input.actor,
          });
          return {
            id: operationRow.id,
            entityId: operationRow.entityId,
            alias: operationRow.alias,
            normalizedAlias: operationRow.normalizedAlias,
          };
        }
        const [row] = await scopedDb
          .select()
          .from(schema.knowledgeEntityAliases)
          .where(
            and(
              eq(schema.knowledgeEntityAliases.accountId, input.accountId),
              eq(schema.knowledgeEntityAliases.scopeKey, entity.scopeKey),
              eq(schema.knowledgeEntityAliases.entityType, entity.entityType),
              eq(schema.knowledgeEntityAliases.normalizedAlias, normalizedAlias),
            ),
          )
          .limit(1);
        if (!row) throw new ScopedKnowledgeConflictError("Entity alias identity conflicted");
        if (row.entityId !== entity.id) {
          throw new ScopedKnowledgeConflictError(
            "Entity alias is already bound to a different entity",
          );
        }
        await recordConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          scope: scopeFromRow(entity),
          operationKind: "entity_alias",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
          resultId: row.id,
          actor: input.actor,
        });
        return {
          id: row.id,
          entityId: row.entityId,
          alias: row.alias,
          normalizedAlias: row.normalizedAlias,
        };
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge entity-alias attach conflicted");
      }
    },
  );
}
