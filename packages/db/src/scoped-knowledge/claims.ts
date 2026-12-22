import type {
  KnowledgeClaimEvidencePolarity,
  KnowledgeClaimOrigin,
  KnowledgeClaimRecord,
  KnowledgeClaimRelationType,
  KnowledgeClaimReviewState,
  KnowledgeFactObjectKind,
  KnowledgeFactRecord,
  ScopedKnowledgeScope,
} from "@opengeni/contracts";
import { and, eq, inArray } from "drizzle-orm";
import * as schema from "../schema";
import type { Database } from "../database";
import {
  type KnowledgeWriteContext,
  ScopedKnowledgeAuthorityError,
  ScopedKnowledgeConflictError,
  ScopedKnowledgeInvalidOperationError,
  ScopedKnowledgeNotFoundError,
  actorColumns,
  boundedText,
  canonicalize,
  normalizedStableKey,
  scopedKnowledgeInputHash,
  sha256,
  translatePersistenceError,
  validateScope,
  withKnowledgeWriteRls,
} from "./context";
import { lockConvergentKnowledgeOperation, recordConvergentKnowledgeOperation } from "./operations";
import { claimFromRow, factFromRow, scopeFromRow } from "./rows";

export async function upsertKnowledgeFact(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    subjectEntityId: string;
    predicateKey: string;
    object:
      | { kind: "entity"; entityId: string }
      | { kind: Exclude<KnowledgeFactObjectKind, "entity">; value: unknown };
  },
): Promise<KnowledgeFactRecord> {
  const predicateKey = normalizedStableKey(input.predicateKey, "predicateKey", 128);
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
        const objectEntityId = input.object.kind === "entity" ? input.object.entityId : null;
        const ids = [input.subjectEntityId, ...(objectEntityId ? [objectEntityId] : [])];
        const entities = await scopedDb
          .select()
          .from(schema.knowledgeEntities)
          .where(inArray(schema.knowledgeEntities.id, ids));
        const subject = entities.find((row) => row.id === input.subjectEntityId);
        const objectEntity =
          objectEntityId === null ? null : entities.find((row) => row.id === objectEntityId);
        if (!subject || (input.object.kind === "entity" && !objectEntity)) {
          throw new ScopedKnowledgeNotFoundError("Knowledge fact entity was not found");
        }
        if (objectEntity && objectEntity.scopeKey !== subject.scopeKey) {
          throw new ScopedKnowledgeInvalidOperationError(
            "Knowledge fact entities must use the same exact scope",
          );
        }
        const objectValue =
          input.object.kind === "entity" ? null : canonicalize(input.object.value);
        if (input.object.kind !== "entity" && objectValue === undefined) {
          throw new ScopedKnowledgeInvalidOperationError("Knowledge fact object value is required");
        }
        const objectHash = scopedKnowledgeInputHash(
          input.object.kind === "entity"
            ? { kind: "entity", entityId: input.object.entityId }
            : { kind: input.object.kind, value: objectValue },
        );
        const inputHash = scopedKnowledgeInputHash({
          subjectEntityId: input.subjectEntityId,
          predicateKey,
          object: input.object,
          actor: input.actor,
        });
        const receiptResultId = await lockConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          operationKind: "fact",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
        });
        if (receiptResultId) {
          const [replayed] = await scopedDb
            .select()
            .from(schema.knowledgeFacts)
            .where(eq(schema.knowledgeFacts.id, receiptResultId))
            .limit(1);
          if (!replayed) {
            throw new ScopedKnowledgeInvalidOperationError(
              "Knowledge fact operation receipt has no visible result",
            );
          }
          return factFromRow(replayed);
        }
        const [created] = await scopedDb
          .insert(schema.knowledgeFacts)
          .values({
            accountId: input.accountId,
            scopeKind: subject.scopeKind,
            scopeWorkspaceId: subject.scopeWorkspaceId,
            scopeSubjectId: subject.scopeSubjectId,
            scopeKey: subject.scopeKey,
            subjectEntityId: subject.id,
            predicateKey,
            objectKind: input.object.kind,
            objectEntityId,
            objectValue,
            objectHash,
            operationId: input.operationId,
            inputHash,
            ...actorColumns(input.actor),
          })
          .onConflictDoNothing()
          .returning();
        if (created) {
          await recordConvergentKnowledgeOperation(scopedDb, {
            accountId: input.accountId,
            scope: scopeFromRow(subject),
            operationKind: "fact",
            operationNamespace: "account",
            operationId: input.operationId,
            inputHash,
            resultId: created.id,
            actor: input.actor,
          });
          return factFromRow(created);
        }
        const [operationRows, naturalRows] = await Promise.all([
          scopedDb
            .select()
            .from(schema.knowledgeFacts)
            .where(
              and(
                eq(schema.knowledgeFacts.accountId, input.accountId),
                eq(schema.knowledgeFacts.operationId, input.operationId),
              ),
            )
            .limit(1),
          scopedDb
            .select()
            .from(schema.knowledgeFacts)
            .where(
              and(
                eq(schema.knowledgeFacts.scopeKey, subject.scopeKey),
                eq(schema.knowledgeFacts.subjectEntityId, subject.id),
                eq(schema.knowledgeFacts.predicateKey, predicateKey),
                eq(schema.knowledgeFacts.objectHash, objectHash),
              ),
            )
            .limit(1),
        ]);
        const operationRow = operationRows[0];
        if (operationRow && operationRow.inputHash !== inputHash) {
          throw new ScopedKnowledgeConflictError(
            "Fact operation id was replayed with different immutable input",
          );
        }
        const row = operationRow ?? naturalRows[0];
        if (!row) throw new ScopedKnowledgeConflictError("Knowledge fact identity conflicted");
        await recordConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          scope: scopeFromRow(subject),
          operationKind: "fact",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
          resultId: row.id,
          actor: input.actor,
        });
        return factFromRow(row);
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge fact upsert conflicted");
      }
    },
  );
}

export async function appendKnowledgeClaim(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    factId: string;
    origin: KnowledgeClaimOrigin;
    confidenceBps: number;
    effectiveAt: string;
    expiresAt?: string | null;
    extractionMethod: string;
    extractionMetadata?: Record<string, unknown> | undefined;
    modelProvider?: string | null;
    modelName?: string | null;
    modelVersion?: string | null;
  },
): Promise<KnowledgeClaimRecord> {
  if (
    !Number.isInteger(input.confidenceBps) ||
    input.confidenceBps < 0 ||
    input.confidenceBps > 10_000
  ) {
    throw new ScopedKnowledgeInvalidOperationError("confidenceBps must be between 0 and 10000");
  }
  const extractionMethod = normalizedStableKey(input.extractionMethod, "extractionMethod", 128);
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
        const [fact] = await scopedDb
          .select()
          .from(schema.knowledgeFacts)
          .where(eq(schema.knowledgeFacts.id, input.factId))
          .limit(1);
        if (!fact) throw new ScopedKnowledgeNotFoundError("Knowledge fact was not found");
        validateScope(scopeFromRow(fact), input.workspaceId, input.actor.initiatingHumanSubjectId);
        const inputHash = scopedKnowledgeInputHash({
          factId: input.factId,
          origin: input.origin,
          confidenceBps: input.confidenceBps,
          effectiveAt: new Date(input.effectiveAt).toISOString(),
          expiresAt: input.expiresAt ? new Date(input.expiresAt).toISOString() : null,
          extractionMethod,
          extractionMetadata: input.extractionMetadata ?? {},
          modelProvider: input.modelProvider ?? null,
          modelName: input.modelName ?? null,
          modelVersion: input.modelVersion ?? null,
          actor: input.actor,
        });
        const [created] = await scopedDb
          .insert(schema.knowledgeClaims)
          .values({
            accountId: input.accountId,
            scopeKind: fact.scopeKind,
            scopeWorkspaceId: fact.scopeWorkspaceId,
            scopeSubjectId: fact.scopeSubjectId,
            scopeKey: fact.scopeKey,
            factId: fact.id,
            origin: input.origin,
            confidenceBps: input.confidenceBps,
            effectiveAt: new Date(input.effectiveAt),
            expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
            extractionMethod,
            extractionMetadata: input.extractionMetadata ?? {},
            modelProvider: input.modelProvider ?? null,
            modelName: input.modelName ?? null,
            modelVersion: input.modelVersion ?? null,
            operationId: input.operationId,
            inputHash,
            ...actorColumns(input.actor),
          })
          .onConflictDoNothing()
          .returning();
        const row =
          created ??
          (
            await scopedDb
              .select()
              .from(schema.knowledgeClaims)
              .where(
                and(
                  eq(schema.knowledgeClaims.accountId, input.accountId),
                  eq(schema.knowledgeClaims.operationId, input.operationId),
                ),
              )
              .limit(1)
          )[0];
        if (!row || row.inputHash !== inputHash) {
          throw new ScopedKnowledgeConflictError(
            "Claim operation id was replayed with different immutable input",
          );
        }
        return claimFromRow(row);
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge claim append conflicted");
      }
    },
  );
}

export async function linkKnowledgeClaims(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    relationType: KnowledgeClaimRelationType;
    fromClaimId: string;
    toClaimId: string;
  },
): Promise<{
  id: string;
  relationType: KnowledgeClaimRelationType;
  fromClaimId: string;
  toClaimId: string;
}> {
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
        let fromClaimId = input.fromClaimId;
        let toClaimId = input.toClaimId;
        if (input.relationType === "conflicts_with" && fromClaimId.localeCompare(toClaimId) > 0) {
          [fromClaimId, toClaimId] = [toClaimId, fromClaimId];
        }
        const claims = await scopedDb
          .select()
          .from(schema.knowledgeClaims)
          .where(inArray(schema.knowledgeClaims.id, [fromClaimId, toClaimId]));
        if (claims.length !== 2 || claims[0]!.scopeKey !== claims[1]!.scopeKey) {
          throw new ScopedKnowledgeInvalidOperationError(
            "Claim relations require two claims in the same exact scope",
          );
        }
        const claim = claims[0]!;
        const inputHash = scopedKnowledgeInputHash({
          relationType: input.relationType,
          fromClaimId,
          toClaimId,
          actor: input.actor,
        });
        const receiptResultId = await lockConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          operationKind: "claim_relation",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
        });
        if (receiptResultId) {
          const [replayed] = await scopedDb
            .select()
            .from(schema.knowledgeClaimRelations)
            .where(eq(schema.knowledgeClaimRelations.id, receiptResultId))
            .limit(1);
          if (!replayed) {
            throw new ScopedKnowledgeInvalidOperationError(
              "Knowledge claim-relation operation receipt has no visible result",
            );
          }
          return {
            id: replayed.id,
            relationType: replayed.relationType as KnowledgeClaimRelationType,
            fromClaimId: replayed.fromClaimId,
            toClaimId: replayed.toClaimId,
          };
        }
        const [created] = await scopedDb
          .insert(schema.knowledgeClaimRelations)
          .values({
            accountId: input.accountId,
            scopeKind: claim.scopeKind,
            scopeWorkspaceId: claim.scopeWorkspaceId,
            scopeSubjectId: claim.scopeSubjectId,
            scopeKey: claim.scopeKey,
            relationType: input.relationType,
            fromClaimId,
            toClaimId,
            operationId: input.operationId,
            inputHash,
            ...actorColumns(input.actor),
          })
          .onConflictDoNothing()
          .returning();
        if (created) {
          await recordConvergentKnowledgeOperation(scopedDb, {
            accountId: input.accountId,
            scope: scopeFromRow(claim),
            operationKind: "claim_relation",
            operationNamespace: "account",
            operationId: input.operationId,
            inputHash,
            resultId: created.id,
            actor: input.actor,
          });
          return {
            id: created.id,
            relationType: created.relationType as KnowledgeClaimRelationType,
            fromClaimId: created.fromClaimId,
            toClaimId: created.toClaimId,
          };
        }
        const [operationRow] = await scopedDb
          .select()
          .from(schema.knowledgeClaimRelations)
          .where(
            and(
              eq(schema.knowledgeClaimRelations.accountId, input.accountId),
              eq(schema.knowledgeClaimRelations.operationId, input.operationId),
            ),
          )
          .limit(1);
        if (operationRow) {
          if (
            operationRow.inputHash !== inputHash ||
            operationRow.scopeKind !== claim.scopeKind ||
            operationRow.scopeWorkspaceId !== claim.scopeWorkspaceId ||
            operationRow.scopeSubjectId !== claim.scopeSubjectId ||
            operationRow.scopeKey !== claim.scopeKey ||
            operationRow.relationType !== input.relationType ||
            operationRow.fromClaimId !== fromClaimId ||
            operationRow.toClaimId !== toClaimId
          ) {
            throw new ScopedKnowledgeConflictError(
              "Claim-relation operation id was replayed with different immutable input",
            );
          }
          await recordConvergentKnowledgeOperation(scopedDb, {
            accountId: input.accountId,
            scope: scopeFromRow(claim),
            operationKind: "claim_relation",
            operationNamespace: "account",
            operationId: input.operationId,
            inputHash,
            resultId: operationRow.id,
            actor: input.actor,
          });
          return {
            id: operationRow.id,
            relationType: operationRow.relationType as KnowledgeClaimRelationType,
            fromClaimId: operationRow.fromClaimId,
            toClaimId: operationRow.toClaimId,
          };
        }
        const [row] = await scopedDb
          .select()
          .from(schema.knowledgeClaimRelations)
          .where(
            and(
              eq(schema.knowledgeClaimRelations.accountId, input.accountId),
              eq(schema.knowledgeClaimRelations.scopeKey, claim.scopeKey),
              eq(schema.knowledgeClaimRelations.relationType, input.relationType),
              eq(schema.knowledgeClaimRelations.fromClaimId, fromClaimId),
              eq(schema.knowledgeClaimRelations.toClaimId, toClaimId),
            ),
          )
          .limit(1);
        if (!row) throw new ScopedKnowledgeConflictError("Claim relation identity conflicted");
        await recordConvergentKnowledgeOperation(scopedDb, {
          accountId: input.accountId,
          scope: scopeFromRow(claim),
          operationKind: "claim_relation",
          operationNamespace: "account",
          operationId: input.operationId,
          inputHash,
          resultId: row.id,
          actor: input.actor,
        });
        return {
          id: row.id,
          relationType: row.relationType as KnowledgeClaimRelationType,
          fromClaimId: row.fromClaimId,
          toClaimId: row.toClaimId,
        };
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge claim relation conflicted");
      }
    },
  );
}

export async function appendKnowledgeClaimEvidence(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    claimId: string;
    documentVersionId: string;
    polarity: KnowledgeClaimEvidencePolarity;
    documentChunkId?: string | null;
    chunkIndex?: number | null;
    locator?: string | null;
    quoteHash?: string | null;
    contentHash: string;
  },
): Promise<{
  id: string;
  claimId: string;
  documentVersionId: string;
  polarity: KnowledgeClaimEvidencePolarity;
}> {
  const locator = input.locator == null ? null : boundedText(input.locator, "locator", 2048);
  const quoteHash = input.quoteHash == null ? null : sha256(input.quoteHash, "quoteHash");
  const contentHash = sha256(input.contentHash, "contentHash");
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
        const [claims, versions] = await Promise.all([
          scopedDb
            .select()
            .from(schema.knowledgeClaims)
            .where(eq(schema.knowledgeClaims.id, input.claimId))
            .limit(1),
          scopedDb
            .select()
            .from(schema.knowledgeDocumentVersions)
            .where(eq(schema.knowledgeDocumentVersions.id, input.documentVersionId))
            .limit(1),
        ]);
        const claim = claims[0];
        const version = versions[0];
        if (!claim || !version) {
          throw new ScopedKnowledgeNotFoundError(
            "Knowledge claim or document version was not found",
          );
        }
        if (claim.scopeKey !== version.scopeKey) {
          throw new ScopedKnowledgeInvalidOperationError(
            "Claim evidence cannot cross account or scope provenance",
          );
        }
        const inputHash = scopedKnowledgeInputHash({
          claimId: input.claimId,
          documentVersionId: input.documentVersionId,
          polarity: input.polarity,
          documentChunkId: input.documentChunkId ?? null,
          chunkIndex: input.chunkIndex ?? null,
          locator,
          quoteHash,
          contentHash,
          actor: input.actor,
        });
        const [created] = await scopedDb
          .insert(schema.knowledgeClaimEvidence)
          .values({
            accountId: input.accountId,
            scopeKind: claim.scopeKind,
            scopeWorkspaceId: claim.scopeWorkspaceId,
            scopeSubjectId: claim.scopeSubjectId,
            scopeKey: claim.scopeKey,
            claimId: claim.id,
            documentVersionId: version.id,
            polarity: input.polarity,
            documentChunkId: input.documentChunkId ?? null,
            chunkIndex: input.chunkIndex ?? null,
            locator,
            quoteHash,
            contentHash,
            operationId: input.operationId,
            inputHash,
            ...actorColumns(input.actor),
          })
          .onConflictDoNothing()
          .returning();
        const row =
          created ??
          (
            await scopedDb
              .select()
              .from(schema.knowledgeClaimEvidence)
              .where(
                and(
                  eq(schema.knowledgeClaimEvidence.accountId, input.accountId),
                  eq(schema.knowledgeClaimEvidence.operationId, input.operationId),
                ),
              )
              .limit(1)
          )[0];
        if (!row || row.inputHash !== inputHash || row.documentVersionId === null) {
          throw new ScopedKnowledgeConflictError(
            "Claim-evidence operation id was replayed with different input",
          );
        }
        return {
          id: row.id,
          claimId: row.claimId,
          documentVersionId: row.documentVersionId,
          polarity: row.polarity as KnowledgeClaimEvidencePolarity,
        };
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge claim evidence conflicted");
      }
    },
  );
}

export async function appendKnowledgeClaimReview(
  db: Database,
  input: Omit<KnowledgeWriteContext, "scope"> & {
    claimId: string;
    state: KnowledgeClaimReviewState;
    reason: string;
  },
): Promise<{
  id: string;
  claimId: string;
  state: KnowledgeClaimReviewState;
  reviewRevision: number;
}> {
  const reason = boundedText(input.reason, "reason", 4096);
  if (input.state !== "proposed" && input.actor.kind !== "human") {
    throw new ScopedKnowledgeAuthorityError(
      "Claim approval, rejection, and revocation require the initiating human",
    );
  }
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
        const [claim] = await scopedDb
          .select()
          .from(schema.knowledgeClaims)
          .where(eq(schema.knowledgeClaims.id, input.claimId))
          .limit(1);
        if (!claim) throw new ScopedKnowledgeNotFoundError("Knowledge claim was not found");
        const inputHash = scopedKnowledgeInputHash({
          claimId: input.claimId,
          state: input.state,
          reason,
          actor: input.actor,
        });
        const [created] = await scopedDb
          .insert(schema.knowledgeClaimReviews)
          .values({
            accountId: input.accountId,
            scopeKind: claim.scopeKind,
            scopeWorkspaceId: claim.scopeWorkspaceId,
            scopeSubjectId: claim.scopeSubjectId,
            scopeKey: claim.scopeKey,
            claimId: claim.id,
            state: input.state,
            reason,
            operationId: input.operationId,
            inputHash,
            ...actorColumns(input.actor),
          })
          .onConflictDoNothing()
          .returning();
        const row =
          created ??
          (
            await scopedDb
              .select()
              .from(schema.knowledgeClaimReviews)
              .where(
                and(
                  eq(schema.knowledgeClaimReviews.accountId, input.accountId),
                  eq(schema.knowledgeClaimReviews.operationId, input.operationId),
                ),
              )
              .limit(1)
          )[0];
        if (!row || row.inputHash !== inputHash) {
          throw new ScopedKnowledgeConflictError(
            "Claim-review operation id was replayed with different input",
          );
        }
        return {
          id: row.id,
          claimId: row.claimId,
          state: row.state as KnowledgeClaimReviewState,
          reviewRevision: row.reviewRevision,
        };
      } catch (error) {
        if (error instanceof Error && error.name.startsWith("ScopedKnowledge")) throw error;
        translatePersistenceError(error, "Knowledge claim review conflicted");
      }
    },
  );
}
