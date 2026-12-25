import type { EditableArtifactImportFormulaValues } from "@opengeni/contracts/editable-artifacts";
import { sql } from "drizzle-orm";
import { type Database, rawRows, withRlsContext } from "../database";
import {
  parseStableIdArray,
  persistedEditableArtifactActorKey,
  transactionallyAuthorizeEditableArtifactActor,
  validateActorKey,
  validateScope,
} from "./actors";
import { type PersistedEditableArtifactAudience, validateAudience } from "./audience";
import {
  ownSnapshotMetadata,
  predecessorMatches,
  replayResult,
  validateExpectedPredecessor,
  validateGenesisCreation,
  validateOwnedCommitCandidate,
} from "./commit-validation";
import { cloneCommittedTransaction, cloneOperation, cloneOutbox, cloneReceipt } from "./copies";
import {
  EditableArtifactPersistenceError,
  conflict,
  corrupt,
  mapPersistenceError,
  outboxLeaseConflict,
} from "./errors";
import {
  json,
  safeInteger,
  validateClientTransactionId,
  validateHash,
  validateIdentity,
  validateInteger,
  validateLeaseOwner,
  validateOriginOperation,
  validateOriginalImport,
  validateOutboxDeadLetterErrorCode,
  validateOutboxRetryErrorCode,
  validateStableId,
  validateTitle,
} from "./field-validation";
import { sameStringArray } from "./frontiers";
import {
  insertLiveOutbox,
  insertOriginalImportBlobReference,
  insertSnapshotBlobReference,
  insertSnapshotMetadata,
} from "./inserts";
import { validateLiveTicketActor } from "./live-tickets";
import {
  anyUndoTargetClaimed,
  loadArtifactRow,
  loadReceipt,
  loadSnapshotMetadata,
  loadUndoBasis,
} from "./loading";
import {
  artifactFromRow,
  creationReceiptFromRow,
  importNoticeColumn,
  outboxFromRow,
} from "./records";
import type { ArtifactRow, CreationReceiptRow, OutboxRow } from "./rows";
import type {
  AdvancePersistedEditableArtifactAuthorizationRevisionResult,
  ClaimPersistedEditableArtifactLiveOutboxRequest,
  CommitPersistedEditableArtifactSnapshot,
  CreatePersistedEditableArtifactResult,
  CreatePersistedEditableArtifactStoreResult,
  PersistedEditableArtifact,
  PersistedEditableArtifactActor,
  PersistedEditableArtifactKernelState,
  PersistedEditableArtifactLiveOutboxRecord,
  PersistedEditableArtifactOutboxDeadLetterErrorCode,
  PersistedEditableArtifactOutboxRetryErrorCode,
  PersistedEditableArtifactScope,
  PersistedEditableArtifactScopeAuthorizationHead,
  PersistedEditableArtifactSnapshotMetadata,
  PersistedEditableArtifactSnapshotPublicationUnitOfWork,
  PersistedEditableArtifactTransactionBasis,
  ReadPersistedEditableArtifactAtAuthorizationRevisionResult,
  ReadPersistedEditableArtifactTransactionBasisRequest,
  TryCommitPersistedEditableArtifactTransactionRequest,
  TryCommitPersistedEditableArtifactTransactionResult,
} from "./types";
import { PostgresEditableArtifactUnitOfWork } from "./unit-of-work";

/**
 * PostgreSQL authority adapter. Kernel inputs are copied from a detached,
 * repeatable-read basis; only the final write CAS and narrow snapshot metadata
 * publication hold the artifact row lock. Tenant RLS is set and verified in
 * every scoped transaction.
 */
export class PostgresEditableArtifactStore {
  constructor(private readonly db: Database) {}

  async findArtifactCreation(
    scopeInput: PersistedEditableArtifactScope,
    operationKindInput: "create" | "import",
    authorityKeyInput: string,
    idempotencyKeyInput: string,
  ): Promise<CreatePersistedEditableArtifactResult | null> {
    const scope = validateScope(scopeInput);
    const operationKind = validateOriginOperation(operationKindInput);
    const authorityKey = validateActorKey(authorityKeyInput).key;
    const idempotencyKey = validateClientTransactionId(idempotencyKeyInput);
    return await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        const rows = await rawRows<CreationReceiptRow>(
          tx,
          sql`select id, operation_kind, authority_key, idempotency_key, request_hash,
            resource_type, resource_id, result, created_at
          from editable_artifact_idempotency_receipts
          where account_id = ${scope.accountId}::uuid
            and workspace_id = ${scope.workspaceId}::uuid
            and operation_kind = ${operationKind}
            and authority_key_digest = sha256(convert_to(${authorityKey}, 'UTF8'))
            and authority_key = ${authorityKey}
            and idempotency_key = ${idempotencyKey}
          limit 1`,
        );
        const row = rows[0];
        if (!row) return null;
        const creationReceipt = creationReceiptFromRow(scope, row);
        const artifactRow = await loadArtifactRow(tx, scope, creationReceipt.artifactId, false);
        if (!artifactRow) throw corrupt("Artifact creation receipt points at a missing artifact");
        const artifact = artifactFromRow(artifactRow);
        if (artifact.currentSnapshotId !== creationReceipt.genesisSnapshotId) {
          throw corrupt("Artifact creation receipt disagrees with the genesis snapshot pointer");
        }
        const genesisSnapshot = await loadSnapshotMetadata(
          tx,
          scope,
          artifact.id,
          creationReceipt.genesisSnapshotId,
        );
        if (!genesisSnapshot) {
          throw corrupt("Artifact creation receipt points at a missing genesis snapshot");
        }
        return Object.freeze({
          artifact,
          genesisSnapshot,
          creationReceipt,
          replayed: true,
        });
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async createArtifact(input: {
    scope: PersistedEditableArtifactScope;
    artifactId: string;
    authorizationActor: PersistedEditableArtifactActor;
    receiptId: string;
    authorityKey: string;
    idempotencyKey: string;
    requestHash: string;
    operationKind: "create" | "import";
    modality: PersistedEditableArtifact["modality"];
    title: string;
    expectedScopeAuthorizationRevision: number;
    initialArtifactAuthorizationRevision: number;
    createdBySubjectId: string;
    /**
     * Who can open it. Absent means the whole workspace with no owner, as
     * every artifact had before audiences existed. Only me needs an owner.
     */
    audience?: PersistedEditableArtifactAudience;
    genesisSnapshot: PersistedEditableArtifactSnapshotMetadata;
    originalImport?: Readonly<{
      fileId: string;
      blobRefId: string;
      blobReference: string;
      byteSize: number;
      contentHash: string;
      mimeType: string;
      /** Kinds of content the import left out, kept with the artifact. */
      leftOut?: readonly string[];
      /** Cells whose formula this copy does not hold, kept with the artifact. */
      formulaValues?: EditableArtifactImportFormulaValues;
    }>;
    outbox: PersistedEditableArtifactLiveOutboxRecord;
  }): Promise<CreatePersistedEditableArtifactStoreResult> {
    const scope = validateScope(input.scope);
    const artifactId = validateStableId(input.artifactId, "artifact id");
    const authorizationActor = validateLiveTicketActor(input.authorizationActor);
    const receiptId = validateStableId(input.receiptId, "creation receipt id");
    const authorityKey = validateActorKey(input.authorityKey).key;
    if (persistedEditableArtifactActorKey(authorizationActor) !== authorityKey) {
      throw new TypeError("Artifact creation authority does not match its actor key");
    }
    const idempotencyKey = validateClientTransactionId(input.idempotencyKey);
    const requestHash = validateHash(input.requestHash, "creation request hash");
    const operationKind = validateOriginOperation(input.operationKind);
    if ((operationKind === "import") !== Boolean(input.originalImport)) {
      throw new TypeError("Artifact import source does not match its origin operation");
    }
    const expectedScopeAuthorizationRevision = validateInteger(
      input.expectedScopeAuthorizationRevision,
      "expected scope create authorization revision",
      1,
    );
    const initialArtifactAuthorizationRevision = validateInteger(
      input.initialArtifactAuthorizationRevision,
      "initial artifact authorization revision",
      1,
    );
    const title = input.title;
    validateTitle(title);
    const createdBySubjectId = validateIdentity(input.createdBySubjectId, "creator subject id");
    const audience = validateAudience(input.audience);
    if (!["spreadsheet", "presentation", "document"].includes(input.modality)) {
      throw new TypeError("Unsupported editable artifact modality");
    }
    const modality = input.modality;
    const genesisSnapshot = ownSnapshotMetadata(input.genesisSnapshot);
    const originalImport = input.originalImport
      ? validateOriginalImport(input.originalImport, modality)
      : null;
    const importNotice = importNoticeColumn(originalImport);
    const outbox = cloneOutbox(input.outbox);
    const createdAtIso = genesisSnapshot.publishedAt;
    const commonCandidateArtifact = {
      scope,
      id: artifactId,
      title,
      lifecycle: "active" as const,
      authorizationRevision: initialArtifactAuthorizationRevision,
      headSequence: 0,
      stateHash: genesisSnapshot.stateHash,
      currentSnapshotId: null,
      createdAt: createdAtIso,
      updatedAt: createdAtIso,
    } as const;
    const candidateArtifact: PersistedEditableArtifact =
      modality === "spreadsheet"
        ? Object.freeze({
            ...commonCandidateArtifact,
            modality,
            causalFrontier:
              genesisSnapshot.modality === "spreadsheet"
                ? genesisSnapshot.coveredCausalFrontier
                : Object.freeze([]),
          })
        : Object.freeze({ ...commonCandidateArtifact, modality });
    validateGenesisCreation(candidateArtifact, genesisSnapshot, outbox, operationKind);
    return await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(
            ${`editable-artifact:${operationKind}:${scope.accountId}:${scope.workspaceId}:${authorityKey}:${idempotencyKey}`},
            0
          ))`,
        );
        const authorization = await transactionallyAuthorizeEditableArtifactActor(tx, {
          scope,
          artifactId,
          actor: authorizationActor,
          permission: operationKind,
        });
        if (!authorization.allowed) {
          return Object.freeze({ kind: "authorization_stale" as const });
        }
        const prior = await rawRows<CreationReceiptRow>(
          tx,
          sql`
          select id, operation_kind, authority_key, idempotency_key, request_hash,
            resource_type, resource_id, result, created_at
          from editable_artifact_idempotency_receipts
          where account_id = ${scope.accountId}::uuid
            and workspace_id = ${scope.workspaceId}::uuid
            and operation_kind = ${operationKind}
            and authority_key_digest = sha256(convert_to(${authorityKey}, 'UTF8'))
            and authority_key = ${authorityKey}
            and idempotency_key = ${idempotencyKey}
          limit 1`,
        );
        if (prior[0]) {
          if (validateHash(prior[0].request_hash, "stored creation request hash") !== requestHash) {
            throw conflict("Artifact create idempotency key was reused with a different request");
          }
          if (prior[0].resource_type !== "artifact") {
            throw corrupt("Artifact creation receipt points at an invalid resource type");
          }
          const priorArtifactId = validateStableId(
            prior[0].resource_id,
            "created artifact resource id",
          );
          const replayRow = await loadArtifactRow(tx, scope, priorArtifactId, false);
          if (!replayRow) throw corrupt("Artifact creation receipt points at a missing artifact");
          const replayArtifact = artifactFromRow(replayRow);
          const creationReceipt = creationReceiptFromRow(scope, prior[0]);
          if (creationReceipt.artifactId !== priorArtifactId) {
            throw corrupt("Artifact creation receipt result disagrees with its resource");
          }
          if (replayArtifact.currentSnapshotId !== creationReceipt.genesisSnapshotId) {
            throw corrupt("Artifact creation receipt disagrees with the genesis snapshot pointer");
          }
          const replaySnapshot = await loadSnapshotMetadata(
            tx,
            scope,
            priorArtifactId,
            creationReceipt.genesisSnapshotId,
          );
          if (!replaySnapshot) {
            throw corrupt("Artifact creation receipt points at a missing genesis snapshot");
          }
          return Object.freeze({
            kind: "result" as const,
            value: Object.freeze({
              artifact: replayArtifact,
              genesisSnapshot: replaySnapshot,
              creationReceipt,
              replayed: true,
            }),
          });
        }
        if (authorization.revision !== expectedScopeAuthorizationRevision) {
          return Object.freeze({ kind: "authorization_stale" as const });
        }
        const [authorizationHead] = await rawRows<{
          create_revision: string | number | bigint;
        }>(
          tx,
          sql`select opengeni_private.ensure_editable_artifact_scope_authorization_head(
            ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, current_schema()
          ) as create_revision`,
        );
        if (
          !authorizationHead ||
          safeInteger(
            authorizationHead.create_revision,
            "scope create authorization revision",
            1,
          ) !== expectedScopeAuthorizationRevision
        ) {
          return Object.freeze({ kind: "authorization_stale" as const });
        }
        try {
          await tx.execute(sql`
            insert into editable_artifacts (
              account_id, workspace_id, id, modality, title, lifecycle_state,
              authorization_revision, head_sequence, causal_frontier, state_hash,
              current_snapshot_id, created_by_subject_id, visibility, owner_subject_id,
              import_left_out, created_at, updated_at
            ) values (
              ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${artifactId},
              ${modality}, ${title}, 'active', ${initialArtifactAuthorizationRevision},
              0, ${
                modality === "spreadsheet"
                  ? json(
                      genesisSnapshot.modality === "spreadsheet"
                        ? genesisSnapshot.coveredCausalFrontier
                        : [],
                    )
                  : sql`null`
              }::jsonb,
              ${genesisSnapshot.stateHash}, ${genesisSnapshot.snapshotId},
              ${createdBySubjectId}, ${audience.visibility}, ${audience.ownerSubjectId},
              ${importNotice ? json(importNotice) : sql`null`}::jsonb,
              ${createdAtIso}, ${createdAtIso}
            )`);
          await tx.execute(sql`
            insert into editable_artifact_sequence_checkpoints (
              account_id, workspace_id, artifact_id, head_sequence,
              modality, causal_frontier, native_revision, state_hash,
              transaction_id, created_at
            ) values (
              ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${artifactId},
              0, ${modality},
              ${
                modality === "spreadsheet"
                  ? json(
                      genesisSnapshot.modality === "spreadsheet"
                        ? genesisSnapshot.coveredCausalFrontier
                        : [],
                    )
                  : sql`null`
              }::jsonb,
              ${genesisSnapshot.modality === "spreadsheet" ? null : genesisSnapshot.nativeRevision},
              ${genesisSnapshot.stateHash}, null, ${createdAtIso}
            )`);
          await insertSnapshotBlobReference(tx, genesisSnapshot);
          if (originalImport) {
            await insertOriginalImportBlobReference(
              tx,
              scope,
              artifactId,
              originalImport,
              createdAtIso,
            );
          }
          await insertSnapshotMetadata(tx, genesisSnapshot);
          const receiptResult = Object.freeze({
            schemaVersion: 1,
            artifactId,
            genesisSnapshotId: genesisSnapshot.snapshotId,
          });
          await tx.execute(sql`
            insert into editable_artifact_idempotency_receipts (
              account_id, workspace_id, id, artifact_id, operation_kind,
              authority_key, idempotency_key, request_hash, resource_type,
              resource_id, server_transaction_id, result, created_at
            ) values (
              ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${receiptId},
              ${artifactId}, ${operationKind}, ${authorityKey}, ${idempotencyKey},
              ${requestHash}, 'artifact', ${artifactId}, null,
              ${json(receiptResult)}::jsonb, ${createdAtIso}
            )`);
          await insertLiveOutbox(tx, candidateArtifact, outbox);
        } catch (error) {
          throw mapPersistenceError(error, "Editable artifact creation failed");
        }
        const row = await loadArtifactRow(tx, scope, artifactId, false);
        if (!row)
          throw new EditableArtifactPersistenceError(
            "corrupt_history",
            "Created artifact vanished",
          );
        const artifact = artifactFromRow(row);
        return Object.freeze({
          kind: "result" as const,
          value: Object.freeze({
            artifact,
            genesisSnapshot,
            creationReceipt: Object.freeze({
              receiptId,
              scope,
              artifactId,
              operationKind,
              authorityKey,
              idempotencyKey,
              requestHash,
              genesisSnapshotId: genesisSnapshot.snapshotId,
              createdAt: createdAtIso,
            }),
            replayed: false,
          }),
        });
      },
      { isolationLevel: "read committed", accessMode: "read write" },
    );
  }

  async ensureScopeCreateAuthorizationHead(
    scopeInput: PersistedEditableArtifactScope,
  ): Promise<PersistedEditableArtifactScopeAuthorizationHead> {
    const scope = validateScope(scopeInput);
    return await withRlsContext(this.db, scope, async (tx) => {
      const rows = await rawRows<{ create_revision: string | number | bigint }>(
        tx,
        sql`select opengeni_private.ensure_editable_artifact_scope_authorization_head(
          ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, current_schema()
        ) as create_revision`,
      );
      if (!rows[0]) throw corrupt("Scope create authorization head was not materialized");
      return Object.freeze({
        scope,
        createRevision: safeInteger(
          rows[0].create_revision,
          "scope create authorization revision",
          1,
        ),
      });
    });
  }

  async advanceScopeCreateAuthorizationRevision(
    scopeInput: PersistedEditableArtifactScope,
    expectedRevisionInput: number,
    nextRevisionInput: number,
  ): Promise<AdvancePersistedEditableArtifactAuthorizationRevisionResult> {
    const scope = validateScope(scopeInput);
    const expectedRevision = validateInteger(
      expectedRevisionInput,
      "expected scope create authorization revision",
      1,
    );
    const nextRevision = validateInteger(
      nextRevisionInput,
      "next scope create authorization revision",
      1,
    );
    if (nextRevision <= expectedRevision) {
      throw new TypeError("Next scope create authorization revision must advance");
    }
    return await withRlsContext(this.db, scope, async (tx) => {
      const rows = await rawRows<{
        applied: boolean;
        authorization_revision: string | number | bigint;
      }>(
        tx,
        sql`select *
        from opengeni_private.advance_editable_artifact_scope_authorization_revision(
          ${scope.accountId}::uuid,
          ${scope.workspaceId}::uuid,
          ${expectedRevision},
          ${nextRevision},
          current_schema()
        )`,
      );
      if (!rows[0]) throw corrupt("Scope create authorization head advance returned no result");
      return Object.freeze({
        applied: rows[0].applied === true,
        authorizationRevision: safeInteger(
          rows[0].authorization_revision,
          "scope create authorization revision",
          1,
        ),
      });
    });
  }

  async getArtifact(
    scopeInput: PersistedEditableArtifactScope,
    artifactIdInput: string,
  ): Promise<PersistedEditableArtifact | null> {
    const scope = validateScope(scopeInput);
    const artifactId = validateStableId(artifactIdInput, "artifact id");
    return await withRlsContext(this.db, scope, async (tx) => {
      const row = await loadArtifactRow(tx, scope, artifactId, false);
      return row ? artifactFromRow(row) : null;
    });
  }

  async readArtifactAtAuthorizationRevision(
    scopeInput: PersistedEditableArtifactScope,
    artifactIdInput: string,
    expectedAuthorizationRevisionInput: number,
  ): Promise<ReadPersistedEditableArtifactAtAuthorizationRevisionResult> {
    const scope = validateScope(scopeInput);
    const artifactId = validateStableId(artifactIdInput, "artifact id");
    const expectedAuthorizationRevision = validateInteger(
      expectedAuthorizationRevisionInput,
      "expected artifact authorization revision",
      1,
    );
    return await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        // One MVCC read is the fence: absence and a revision mismatch are kept
        // distinct without a check-then-read race.
        const row = await loadArtifactRow(tx, scope, artifactId, false);
        if (!row) return Object.freeze({ kind: "result" as const, artifact: null });
        const artifact = artifactFromRow(row);
        if (artifact.authorizationRevision !== expectedAuthorizationRevision) {
          return Object.freeze({ kind: "authorization_stale" as const });
        }
        return Object.freeze({ kind: "result" as const, artifact });
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async readArtifactsAtAuthorizationRevisions(
    scopeInput: PersistedEditableArtifactScope,
    requestsInput: readonly Readonly<{
      artifactId: string;
      expectedAuthorizationRevision: number;
    }>[],
  ): Promise<
    readonly PromiseSettledResult<ReadPersistedEditableArtifactAtAuthorizationRevisionResult>[]
  > {
    const scope = validateScope(scopeInput);
    if (requestsInput.length > 8) throw new TypeError("Artifact read batch is too large");
    const requests = requestsInput.map((request) => ({
      artifactId: validateStableId(request.artifactId, "artifact id"),
      expectedAuthorizationRevision: validateInteger(
        request.expectedAuthorizationRevision,
        "expected artifact authorization revision",
        1,
      ),
    }));
    if (!requests.length) return [];
    return withRlsContext(
      this.db,
      scope,
      async (tx) => {
        // The same single-statement MVCC fence as the scalar read. Scope and
        // FORCE RLS apply before any row can be matched to an authorization.
        const rows = await rawRows<ArtifactRow>(
          tx,
          sql`
        select account_id, workspace_id, id, modality, title, lifecycle_state,
          authorization_revision, head_sequence, causal_frontier, state_hash, current_snapshot_id,
          import_left_out, created_at, updated_at
        from editable_artifacts
        where account_id = ${scope.accountId}::uuid
          and workspace_id = ${scope.workspaceId}::uuid
          and id in (${sql.join(
            requests.map((request) => sql`${request.artifactId}`),
            sql`, `,
          )})`,
        );
        const byId = new Map(rows.map((row) => [row.id, row]));
        return Promise.allSettled(
          requests.map(async (request) => {
            const row = byId.get(request.artifactId);
            if (!row) return Object.freeze({ kind: "result" as const, artifact: null });
            const artifact = artifactFromRow(row);
            if (artifact.authorizationRevision !== request.expectedAuthorizationRevision) {
              return Object.freeze({ kind: "authorization_stale" as const });
            }
            return Object.freeze({ kind: "result" as const, artifact });
          }),
        );
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async advanceAuthorizationRevision(
    scopeInput: PersistedEditableArtifactScope,
    artifactIdInput: string,
    expectedRevisionInput: number,
    nextRevisionInput: number,
  ): Promise<AdvancePersistedEditableArtifactAuthorizationRevisionResult> {
    const scope = validateScope(scopeInput);
    const artifactId = validateStableId(artifactIdInput, "artifact id");
    const expectedRevision = validateInteger(
      expectedRevisionInput,
      "expected authorization revision",
      0,
    );
    const nextRevision = validateInteger(nextRevisionInput, "next authorization revision", 1);
    if (nextRevision <= expectedRevision) {
      throw new TypeError("Next authorization revision must advance the expected revision");
    }
    return await withRlsContext(this.db, scope, async (tx) => {
      const rows = await rawRows<{
        applied: boolean;
        authorization_revision: string | number | bigint | null;
      }>(
        tx,
        sql`select *
        from opengeni_private.advance_editable_artifact_authorization_revision(
          ${scope.accountId}::uuid,
          ${scope.workspaceId}::uuid,
          ${artifactId},
          ${expectedRevision},
          ${nextRevision},
          current_schema()
        )`,
      );
      const row = rows[0];
      if (!row || row.authorization_revision === null) {
        throw new EditableArtifactPersistenceError(
          "not_found",
          "Editable artifact was not found in the requested tenant scope",
        );
      }
      return Object.freeze({
        applied: row.applied === true,
        authorizationRevision: safeInteger(
          row.authorization_revision,
          "artifact authorization revision",
        ),
      });
    });
  }

  async readTransactionBasis(
    scopeInput: PersistedEditableArtifactScope,
    artifactIdInput: string,
    request: ReadPersistedEditableArtifactTransactionBasisRequest,
  ): Promise<PersistedEditableArtifactTransactionBasis> {
    const scope = validateScope(scopeInput);
    const artifactId = validateStableId(artifactIdInput, "artifact id");
    const actorKey = validateActorKey(request.actorKey).key;
    const clientTransactionId = validateClientTransactionId(request.clientTransactionId);
    const previousLocalTransactionId =
      request.previousLocalTransactionId === null
        ? null
        : validateClientTransactionId(request.previousLocalTransactionId);
    const selectiveUndoOperationIds = parseStableIdArray(
      request.selectiveUndoOperationIds,
      "undo targets",
      10_000,
    );
    return await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        if (request.authorizeCommit) {
          await request.authorizeCommit(tx);
          await tx.execute(sql`select pg_advisory_xact_lock_shared(
            hashtextextended(${`session-tenancy:${scope.workspaceId}`}, 0))`);
        }
        const row = await loadArtifactRow(tx, scope, artifactId, false);
        if (!row) {
          throw new EditableArtifactPersistenceError(
            "not_found",
            "Editable artifact was not found in the requested tenant scope",
          );
        }
        const unitOfWork = new PostgresEditableArtifactUnitOfWork(tx, artifactFromRow(row));
        const priorReceipt = await unitOfWork.findReceipt(actorKey, clientTransactionId);
        if (priorReceipt) {
          await request.authorizeCommit?.(tx);
          return Object.freeze({ kind: "existing" as const, receipt: priorReceipt });
        }
        const predecessor = previousLocalTransactionId
          ? await unitOfWork.findReceipt(actorKey, previousLocalTransactionId)
          : null;
        const undoTargets = await loadUndoBasis(tx, scope, artifactId, selectiveUndoOperationIds);
        const kernelState = await unitOfWork.kernelState();
        return Object.freeze({
          kind: "basis" as const,
          artifact: unitOfWork.artifact(),
          predecessor,
          undoTargets,
          kernelState,
        });
      },
      // Every basis member must describe one MVCC snapshot, but no row lock may
      // survive the read. The pure kernel can safely run after this resolves.
      request.authorizeCommit
        ? { isolationLevel: "repeatable read", accessMode: "read write" }
        : { isolationLevel: "repeatable read", accessMode: "read only" },
      request.authorizeCommit ? "none" : "shared",
    );
  }

  async readCurrentKernelState(
    scopeInput: PersistedEditableArtifactScope,
    artifactIdInput: string,
    expectedAuthorizationRevisionInput: number,
  ): Promise<
    | Readonly<{ kind: "basis"; state: PersistedEditableArtifactKernelState }>
    | Readonly<{ kind: "authorization_stale" }>
  > {
    const scope = validateScope(scopeInput);
    const artifactId = validateStableId(artifactIdInput, "artifact id");
    const expectedAuthorizationRevision = validateInteger(
      expectedAuthorizationRevisionInput,
      "expected compaction authorization revision",
      1,
    );
    return await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        const row = await loadArtifactRow(tx, scope, artifactId, false);
        if (!row) {
          throw new EditableArtifactPersistenceError(
            "not_found",
            "Editable artifact was not found in the requested tenant scope",
          );
        }
        const artifact = artifactFromRow(row);
        if (artifact.authorizationRevision !== expectedAuthorizationRevision) {
          return Object.freeze({ kind: "authorization_stale" as const });
        }
        const unitOfWork = new PostgresEditableArtifactUnitOfWork(tx, artifact);
        return Object.freeze({ kind: "basis" as const, state: await unitOfWork.kernelState() });
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
  }

  async tryCommitAppliedTransaction(
    request: TryCommitPersistedEditableArtifactTransactionRequest,
  ): Promise<TryCommitPersistedEditableArtifactTransactionResult> {
    const scope = validateScope(request.scope);
    const artifactId = validateStableId(request.artifactId, "artifact id");
    if (request.expectedLifecycle !== "active") {
      throw new TypeError("Optimistic artifact commit requires the active lifecycle");
    }
    const actorKey = validateActorKey(request.actorKey).key;
    const clientTransactionId = validateClientTransactionId(request.clientTransactionId);
    const requestHash = validateHash(request.requestHash, "request hash");
    const authorizationActor = validateLiveTicketActor(request.authorizationActor);
    if (persistedEditableArtifactActorKey(authorizationActor) !== actorKey) {
      throw new TypeError("Artifact commit authority does not match its actor key");
    }
    const expectedAuthorizationRevision = validateInteger(
      request.expectedAuthorizationRevision,
      "expected authorization revision",
      0,
    );
    const expectedUndoTargets = parseStableIdArray(
      request.expectedUnclaimedUndoTargets,
      "expected unclaimed undo targets",
      10_000,
    );
    const expectedPredecessor = validateExpectedPredecessor(request.expectedPredecessor);
    if (
      request.receipt.scope.accountId !== scope.accountId ||
      request.receipt.scope.workspaceId !== scope.workspaceId ||
      request.receipt.artifactId !== artifactId ||
      request.receipt.actorKey !== actorKey ||
      request.receipt.clientTransactionId !== clientTransactionId ||
      request.receipt.requestHash !== requestHash ||
      (request.receipt.modality === "spreadsheet"
        ? !sameStringArray(request.receipt.selectiveUndoOperationIds, expectedUndoTargets)
        : expectedUndoTargets.length !== 0) ||
      (expectedPredecessor === null) !== (request.receipt.previousLocalTransactionId === null) ||
      (expectedPredecessor !== null &&
        request.receipt.previousLocalTransactionId !== expectedPredecessor.clientTransactionId)
    ) {
      throw new TypeError("Optimistic commit preconditions do not match its durable receipt");
    }
    if (expectedPredecessor && expectedPredecessor.actorKey !== actorKey) {
      throw new TypeError("Optimistic predecessor authority does not match the durable receipt");
    }
    // Own every mutable byte buffer and nested collection before the first
    // await. The caller may retain its candidate while this transaction waits;
    // later mutation must never change what was validated or persisted.
    const candidate: TryCommitPersistedEditableArtifactTransactionRequest = Object.freeze({
      ...request,
      scope,
      artifactId,
      actorKey,
      clientTransactionId,
      requestHash,
      expectedAuthorizationRevision,
      authorizationActor,
      expectedPredecessor,
      expectedUnclaimedUndoTargets: expectedUndoTargets,
      receipt: cloneReceipt(request.receipt),
      operations: Object.freeze(request.operations.map(cloneOperation)),
      committedTransaction: cloneCommittedTransaction(request.committedTransaction),
      outbox: cloneOutbox(request.outbox),
    });
    validateOwnedCommitCandidate(candidate);

    return await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        // Live authority takes its canonical lifecycle/source locks before the
        // aggregate. Keep every lock on this transaction through persistence.
        if (candidate.authorizeCommit) {
          await candidate.authorizeCommit(tx);
          await tx.execute(sql`select pg_advisory_xact_lock_shared(
            hashtextextended(${`session-tenancy:${scope.workspaceId}`}, 0))`);
        }
        const row = await loadArtifactRow(tx, scope, artifactId, true);
        if (!row) {
          throw new EditableArtifactPersistenceError(
            "not_found",
            "Editable artifact was not found in the requested tenant scope",
          );
        }

        const authorization = await transactionallyAuthorizeEditableArtifactActor(tx, {
          scope,
          artifactId,
          actor: authorizationActor,
          permission: "edit",
        });
        if (!authorization.allowed) {
          return Object.freeze({ kind: "stale" as const });
        }

        // Another candidate may have committed while this transaction waited
        // for the aggregate lock. Recheck idempotency before judging the head.
        const priorAfterLock = await loadReceipt(
          tx,
          scope,
          artifactId,
          actorKey,
          clientTransactionId,
        );
        if (priorAfterLock) {
          await candidate.authorizeCommit?.(tx);
          return replayResult(priorAfterLock);
        }

        const artifact = artifactFromRow(row);
        if (
          authorization.revision !== candidate.expectedAuthorizationRevision ||
          artifact.lifecycle !== candidate.expectedLifecycle ||
          artifact.authorizationRevision !== candidate.expectedAuthorizationRevision ||
          artifact.headSequence !== candidate.expectedHeadSequence
        ) {
          return Object.freeze({ kind: "stale" as const });
        }

        const unitOfWork = new PostgresEditableArtifactUnitOfWork(tx, artifact);
        if (expectedPredecessor) {
          const predecessor = await unitOfWork.findReceipt(
            expectedPredecessor.actorKey,
            expectedPredecessor.clientTransactionId,
          );
          if (!predecessorMatches(predecessor, expectedPredecessor)) {
            return Object.freeze({ kind: "stale" as const });
          }
        }
        if (
          expectedUndoTargets.length > 0 &&
          (await anyUndoTargetClaimed(tx, scope, artifactId, expectedUndoTargets))
        ) {
          return Object.freeze({ kind: "stale" as const });
        }

        // Database source locks already protect durable revocation. A host
        // callback can change while the aggregate lock waits, so refresh it
        // again at the final write fence on the same transaction.
        await candidate.authorizeCommit?.(tx);
        await unitOfWork.commitAppliedTransaction(candidate);
        return Object.freeze({
          kind: "committed" as const,
          receipt: cloneReceipt(candidate.receipt),
        });
      },
      { isolationLevel: "read committed", accessMode: "read write" },
      candidate.authorizeCommit ? "none" : "shared",
    );
  }

  async withSnapshotPublicationLock<T>(
    scopeInput: PersistedEditableArtifactScope,
    artifactIdInput: string,
    callback: (unitOfWork: PersistedEditableArtifactSnapshotPublicationUnitOfWork) => Promise<T>,
  ): Promise<T> {
    const scope = validateScope(scopeInput);
    const artifactId = validateStableId(artifactIdInput, "artifact id");
    return await withRlsContext(
      this.db,
      scope,
      async (tx) => {
        const row = await loadArtifactRow(tx, scope, artifactId, true);
        if (!row) {
          throw new EditableArtifactPersistenceError(
            "not_found",
            "Editable artifact was not found in the requested tenant scope",
          );
        }
        const unitOfWork = new PostgresEditableArtifactUnitOfWork(tx, artifactFromRow(row));
        let open = true;
        const assertOpen = (): void => {
          if (!open) throw conflict("Snapshot publication transaction is already closed");
        };
        const snapshotUnitOfWork: PersistedEditableArtifactSnapshotPublicationUnitOfWork =
          Object.freeze({
            artifact: () => {
              assertOpen();
              return unitOfWork.artifact();
            },
            checkpoint: (headSequence: number) => {
              assertOpen();
              return unitOfWork.checkpoint(headSequence);
            },
            findSnapshot: (snapshotId: string) => {
              assertOpen();
              return unitOfWork.findSnapshot(snapshotId);
            },
            commitSnapshot: (input: CommitPersistedEditableArtifactSnapshot) => {
              assertOpen();
              return unitOfWork.commitSnapshot(input);
            },
          });
        try {
          return await callback(snapshotUnitOfWork);
        } finally {
          open = false;
        }
      },
      { isolationLevel: "read committed", accessMode: "read write" },
    );
  }

  async claimLiveOutbox(
    request: ClaimPersistedEditableArtifactLiveOutboxRequest,
  ): Promise<readonly PersistedEditableArtifactLiveOutboxRecord[]> {
    const owner = validateLeaseOwner(request.owner);
    const leaseDurationMs = validateInteger(
      request.leaseDurationMs,
      "lease duration",
      1,
      86_400_000,
    );
    const limit = validateInteger(request.limit, "claim limit", 1, 1_000);
    const rows = await rawRows<OutboxRow>(
      this.db,
      sql`select * from opengeni_private.claim_editable_artifact_live_outbox(
        ${owner}, ${leaseDurationMs}, ${limit}, current_schema()
      )`,
    );
    return Object.freeze(rows.map(outboxFromRow));
  }

  async markLiveOutboxPublished(input: {
    outboxId: string;
    owner: string;
    attemptCount: number;
  }): Promise<void> {
    const outboxId = validateStableId(input.outboxId, "outbox id");
    const owner = validateLeaseOwner(input.owner);
    const attemptCount = validateInteger(
      input.attemptCount,
      "outbox fencing attempt",
      1,
      1_000_000,
    );
    const rows = await rawRows<{ applied: boolean }>(
      this.db,
      sql`select opengeni_private.mark_editable_artifact_live_outbox_published(
        ${outboxId}, ${owner}, ${attemptCount}, current_schema()
      ) as applied`,
    );
    if (rows[0]?.applied !== true) throw outboxLeaseConflict();
  }

  async renewLiveOutbox(input: {
    outboxId: string;
    owner: string;
    attemptCount: number;
    leaseDurationMs: number;
  }): Promise<void> {
    const outboxId = validateStableId(input.outboxId, "outbox id");
    const owner = validateLeaseOwner(input.owner);
    const attemptCount = validateInteger(
      input.attemptCount,
      "outbox fencing attempt",
      1,
      1_000_000,
    );
    const leaseDurationMs = validateInteger(input.leaseDurationMs, "lease duration", 1, 86_400_000);
    const rows = await rawRows<{ applied: boolean }>(
      this.db,
      sql`select opengeni_private.renew_editable_artifact_live_outbox(
        ${outboxId}, ${owner}, ${attemptCount}, ${leaseDurationMs}, current_schema()
      ) as applied`,
    );
    if (rows[0]?.applied !== true) throw outboxLeaseConflict();
  }

  async retryLiveOutbox(input: {
    outboxId: string;
    owner: string;
    attemptCount: number;
    retryDelayMs: number;
    errorCode: PersistedEditableArtifactOutboxRetryErrorCode;
  }): Promise<void> {
    const outboxId = validateStableId(input.outboxId, "outbox id");
    const owner = validateLeaseOwner(input.owner);
    const attemptCount = validateInteger(
      input.attemptCount,
      "outbox fencing attempt",
      1,
      1_000_000,
    );
    const retryDelayMs = validateInteger(input.retryDelayMs, "outbox retry delay", 1, 86_400_000);
    const validatedErrorCode = validateOutboxRetryErrorCode(input.errorCode);
    const rows = await rawRows<{ applied: boolean }>(
      this.db,
      sql`select opengeni_private.retry_editable_artifact_live_outbox(
        ${outboxId}, ${owner}, ${attemptCount}, ${retryDelayMs}, ${validatedErrorCode}, current_schema()
      ) as applied`,
    );
    if (rows[0]?.applied !== true) throw outboxLeaseConflict();
  }

  async deadLetterLiveOutbox(input: {
    outboxId: string;
    owner: string;
    attemptCount: number;
    errorCode: PersistedEditableArtifactOutboxDeadLetterErrorCode;
  }): Promise<void> {
    const outboxId = validateStableId(input.outboxId, "outbox id");
    const owner = validateLeaseOwner(input.owner);
    const attemptCount = validateInteger(
      input.attemptCount,
      "outbox fencing attempt",
      1,
      1_000_000,
    );
    const validatedErrorCode = validateOutboxDeadLetterErrorCode(input.errorCode);
    const rows = await rawRows<{ applied: boolean }>(
      this.db,
      sql`select opengeni_private.dead_letter_editable_artifact_live_outbox(
        ${outboxId}, ${owner}, ${attemptCount}, ${validatedErrorCode}, current_schema()
      ) as applied`,
    );
    if (rows[0]?.applied !== true) throw outboxLeaseConflict();
  }

  async releaseLiveOutbox(input: {
    outboxId: string;
    owner: string;
    attemptCount: number;
  }): Promise<void> {
    const outboxId = validateStableId(input.outboxId, "outbox id");
    const owner = validateLeaseOwner(input.owner);
    const attemptCount = validateInteger(
      input.attemptCount,
      "outbox fencing attempt",
      1,
      1_000_000,
    );
    const rows = await rawRows<{ applied: boolean }>(
      this.db,
      sql`select opengeni_private.release_editable_artifact_live_outbox(
        ${outboxId}, ${owner}, ${attemptCount}, current_schema()
      ) as applied`,
    );
    if (rows[0]?.applied !== true) throw outboxLeaseConflict();
  }
}
