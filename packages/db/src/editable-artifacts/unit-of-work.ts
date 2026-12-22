import { sql } from "drizzle-orm";
import { createHash } from "node:crypto";
import { type Database, rawRows } from "../database";
import {
  parseFrontier,
  parseStableIdArray,
  transactionallyAuthorizeEditableArtifactActor,
  validateActorKey,
} from "./actors";
import {
  ownSnapshotCommit,
  validateAppliedCommit,
  validateSnapshotCommit,
  validateSnapshotOutbox,
  validateTransactionOutbox,
} from "./commit-validation";
import { cloneArtifact } from "./copies";
import { EditableArtifactPersistenceError, conflict, corrupt, mapPersistenceError } from "./errors";
import {
  EDITABLE_ARTIFACT_KERNEL_TAIL_MAX_BYTES,
  iso,
  json,
  safeInteger,
  serializedModality,
  validateClientTransactionId,
  validateHash,
  validateInteger,
  validateStableId,
} from "./field-validation";
import { cloneFrontier, mergeFrontiers, sameFrontier } from "./frontiers";
import { insertLiveOutbox, insertSnapshotMetadata } from "./inserts";
import { loadReceipt, loadSnapshotMetadata } from "./loading";
import { committedTransactionFromRow, operationFromRow } from "./records";
import type { CommittedTransactionRow, OperationRow } from "./rows";
import type {
  CommitPersistedEditableArtifactSnapshot,
  CommitPersistedEditableArtifactSnapshotResult,
  CommitPersistedEditableArtifactTransaction,
  PersistedEditableArtifact,
  PersistedEditableArtifactCommittedTransactionRecord,
  PersistedEditableArtifactKernelState,
  PersistedEditableArtifactLiveOutboxRecord,
  PersistedEditableArtifactOperationRecord,
  PersistedEditableArtifactReceipt,
  PersistedEditableArtifactSequenceCheckpoint,
  PersistedEditableArtifactSnapshotMetadata,
  PersistedEditableArtifactUnitOfWork,
} from "./types";

export const EDITABLE_ARTIFACT_KERNEL_TAIL_MAX_TRANSACTIONS = 100_000;

export class PostgresEditableArtifactUnitOfWork implements PersistedEditableArtifactUnitOfWork {
  private committed = false;

  constructor(
    private readonly tx: Database,
    private currentArtifact: PersistedEditableArtifact,
  ) {}

  artifact(): PersistedEditableArtifact {
    return cloneArtifact(this.currentArtifact);
  }

  async findReceipt(
    actorKeyInput: string,
    clientTransactionIdInput: string,
  ): Promise<PersistedEditableArtifactReceipt | null> {
    const actorKey = validateActorKey(actorKeyInput).key;
    const clientTransactionId = validateClientTransactionId(clientTransactionIdInput);
    return await loadReceipt(
      this.tx,
      this.currentArtifact.scope,
      this.currentArtifact.id,
      actorKey,
      clientTransactionId,
    );
  }

  async findOperation(
    operationIdInput: string,
  ): Promise<PersistedEditableArtifactOperationRecord | null> {
    const operationId = validateStableId(operationIdInput, "operation id");
    const rows = await rawRows<OperationRow>(
      this.tx,
      sql`select account_id, workspace_id, artifact_id, transaction_id,
        operation_id, operation_index, sequence, dot_replica_id, dot_counter,
        actor_key, created_at
      from editable_artifact_operations
      where account_id = ${this.currentArtifact.scope.accountId}::uuid
        and workspace_id = ${this.currentArtifact.scope.workspaceId}::uuid
        and artifact_id = ${this.currentArtifact.id}
        and operation_id = ${operationId}
      limit 1`,
    );
    return rows[0] ? operationFromRow(rows[0]) : null;
  }

  async findUndoClaim(operationIdInput: string): Promise<string | null> {
    const operationId = validateStableId(operationIdInput, "operation id");
    const rows = await rawRows<{ claiming_transaction_id: string }>(
      this.tx,
      sql`
      select claiming_transaction_id
      from editable_artifact_undo_claims
      where account_id = ${this.currentArtifact.scope.accountId}::uuid
        and workspace_id = ${this.currentArtifact.scope.workspaceId}::uuid
        and artifact_id = ${this.currentArtifact.id}
        and target_operation_id = ${operationId}
      limit 1`,
    );
    return rows[0]
      ? validateStableId(rows[0].claiming_transaction_id, "claiming transaction id")
      : null;
  }

  async kernelState(): Promise<PersistedEditableArtifactKernelState> {
    const snapshot = this.currentArtifact.currentSnapshotId
      ? await this.findSnapshot(this.currentArtifact.currentSnapshotId)
      : null;
    if (this.currentArtifact.currentSnapshotId && !snapshot) {
      throw corrupt("Artifact current snapshot pointer has no immutable snapshot");
    }
    if (snapshot && snapshot.modality !== this.currentArtifact.modality) {
      throw corrupt("Artifact current snapshot modality differs from its durable artifact");
    }
    const coveredSequence = snapshot?.coveredHeadSequence ?? 0;
    const expectedSequenceSpan = this.currentArtifact.headSequence - coveredSequence;
    if (expectedSequenceSpan < 0) throw corrupt("Snapshot coverage is beyond artifact head");
    const [tailFacts] = await rawRows<{
      transaction_count: string | number | bigint;
      operation_count: string | number | bigint;
      byte_size: string | number | bigint;
    }>(
      this.tx,
      sql`select
        count(*) as transaction_count,
        coalesce(sum(operation_count), 0) as operation_count,
        coalesce(sum(committed_transaction_byte_size), 0) as byte_size
      from editable_artifact_transactions
      where account_id = ${this.currentArtifact.scope.accountId}::uuid
        and workspace_id = ${this.currentArtifact.scope.workspaceId}::uuid
        and artifact_id = ${this.currentArtifact.id}
        and sequence_start > ${coveredSequence}`,
    );
    const storedTransactionCount = safeInteger(
      tailFacts?.transaction_count ?? 0,
      "stored committed transaction tail count",
    );
    const storedOperationCount = safeInteger(
      tailFacts?.operation_count ?? 0,
      "stored committed transaction operation count",
    );
    const storedByteSize = safeInteger(
      tailFacts?.byte_size ?? 0,
      "stored committed transaction tail bytes",
    );
    if (
      (this.currentArtifact.modality === "spreadsheet" &&
        storedOperationCount !== expectedSequenceSpan) ||
      (this.currentArtifact.modality !== "spreadsheet" &&
        (storedOperationCount !== 0 || storedTransactionCount !== expectedSequenceSpan))
    ) {
      throw corrupt("Committed transaction tail does not match the authoritative head");
    }
    if (storedTransactionCount > EDITABLE_ARTIFACT_KERNEL_TAIL_MAX_TRANSACTIONS) {
      throw new EditableArtifactPersistenceError(
        "history_limit",
        "Artifact committed transaction tail exceeds its replay count limit; publish a snapshot",
      );
    }
    if (storedByteSize > EDITABLE_ARTIFACT_KERNEL_TAIL_MAX_BYTES) {
      throw new EditableArtifactPersistenceError(
        "history_limit",
        "Artifact committed transaction tail exceeds its byte replay limit; publish a snapshot",
      );
    }
    const rows = await rawRows<CommittedTransactionRow>(
      this.tx,
      sql`select account_id, workspace_id, artifact_id, id, request_hash,
        modality, sequence_start, sequence_end, prior_state_hash, state_hash,
        replica_id, replica_counter, resolved_causal_base, resulting_causal_frontier,
        operation_count, operation_ids, operation_protocol_version, model_schema_version,
        commit_protocol_version, prior_native_revision, native_revision, command_count,
        native_receipt_byte_size, native_receipt_hash, native_receipt_bytes,
        kernel_version, committed_transaction_byte_size, committed_transaction_hash,
        committed_transaction_bytes, committed_at
      from editable_artifact_transactions
      where account_id = ${this.currentArtifact.scope.accountId}::uuid
        and workspace_id = ${this.currentArtifact.scope.workspaceId}::uuid
        and artifact_id = ${this.currentArtifact.id}
        and sequence_start > ${coveredSequence}
      order by sequence_start
      limit ${EDITABLE_ARTIFACT_KERNEL_TAIL_MAX_TRANSACTIONS + 1}`,
    );
    if (rows.length !== storedTransactionCount) {
      throw corrupt("Committed transaction tail changed during its repeatable read");
    }
    const committedTransactionTail = rows.map((row) =>
      committedTransactionFromRow(row, this.currentArtifact.modality),
    );
    let expectedSequence = coveredSequence + 1;
    let reconstructedBytes = 0;
    for (const transaction of committedTransactionTail) {
      if (transaction.sequenceStart !== expectedSequence) {
        throw corrupt("Committed transaction history contains a sequence gap");
      }
      expectedSequence = transaction.sequenceEnd + 1;
      reconstructedBytes += transaction.committedTransactionBytes.byteLength;
    }
    if (expectedSequence !== this.currentArtifact.headSequence + 1) {
      throw corrupt("Committed transaction history does not end at the artifact head");
    }
    if (reconstructedBytes !== storedByteSize) {
      throw corrupt("Committed transaction tail byte preflight disagrees with reconstruction");
    }
    if (this.currentArtifact.modality === "spreadsheet") {
      if (snapshot?.modality !== undefined && snapshot.modality !== "spreadsheet") {
        throw corrupt("Spreadsheet artifact has a serialized snapshot");
      }
      if (committedTransactionTail.some((entry) => entry.modality !== "spreadsheet")) {
        throw corrupt("Spreadsheet artifact has a serialized transaction tail");
      }
      return Object.freeze({
        modality: "spreadsheet" as const,
        artifact: cloneArtifact(this.currentArtifact),
        snapshot: (snapshot ?? null) as Extract<
          PersistedEditableArtifactSnapshotMetadata,
          { modality: "spreadsheet" }
        > | null,
        tailTransactionCount: storedTransactionCount,
        tailByteSize: storedByteSize,
        committedTransactionTail: Object.freeze(
          committedTransactionTail as Extract<
            PersistedEditableArtifactCommittedTransactionRecord,
            { modality: "spreadsheet" }
          >[],
        ),
      });
    }
    if (
      snapshot?.modality === "spreadsheet" ||
      committedTransactionTail.some((entry) => entry.modality !== this.currentArtifact.modality)
    ) {
      throw corrupt("Serialized artifact history contains a cross-modality record");
    }
    return Object.freeze({
      modality: this.currentArtifact.modality,
      artifact: cloneArtifact(this.currentArtifact),
      snapshot: (snapshot ?? null) as Extract<
        PersistedEditableArtifactSnapshotMetadata,
        { modality: "document" | "presentation" }
      > | null,
      tailTransactionCount: storedTransactionCount,
      tailByteSize: storedByteSize,
      baseNativeRevision: snapshot?.nativeRevision ?? 0,
      committedTransactionTail: Object.freeze(
        committedTransactionTail as Extract<
          PersistedEditableArtifactCommittedTransactionRecord,
          { modality: "document" | "presentation" }
        >[],
      ),
    });
  }

  async checkpoint(
    headSequenceInput: number,
  ): Promise<PersistedEditableArtifactSequenceCheckpoint | null> {
    const headSequence = validateInteger(
      headSequenceInput,
      "checkpoint sequence",
      0,
      Number.MAX_SAFE_INTEGER,
    );
    const rows = await rawRows<{
      head_sequence: string | number | bigint;
      modality: string;
      causal_frontier: unknown | null;
      native_revision: string | number | bigint | null;
      state_hash: string;
    }>(
      this.tx,
      sql`
      select head_sequence, modality, causal_frontier, native_revision, state_hash
      from editable_artifact_sequence_checkpoints
      where account_id = ${this.currentArtifact.scope.accountId}::uuid
        and workspace_id = ${this.currentArtifact.scope.workspaceId}::uuid
        and artifact_id = ${this.currentArtifact.id}
        and head_sequence = ${headSequence}
      limit 1`,
    );
    if (!rows[0]) return null;
    const row = rows[0];
    if (row.modality !== this.currentArtifact.modality) {
      throw corrupt("Checkpoint modality differs from its durable artifact");
    }
    const common = {
      modality: row.modality,
      headSequence: safeInteger(row.head_sequence, "checkpoint sequence"),
      stateHash: validateHash(row.state_hash, "checkpoint state hash"),
    } as const;
    return row.modality === "spreadsheet"
      ? Object.freeze({
          ...common,
          modality: "spreadsheet" as const,
          causalFrontier: parseFrontier(row.causal_frontier),
        })
      : Object.freeze({
          ...common,
          modality: serializedModality(row.modality, "checkpoint modality"),
          nativeRevision: safeInteger(row.native_revision, "checkpoint native revision"),
        });
  }

  async findSnapshot(
    snapshotIdInput: string,
  ): Promise<PersistedEditableArtifactSnapshotMetadata | null> {
    const snapshotId = validateStableId(snapshotIdInput, "snapshot id");
    return await loadSnapshotMetadata(
      this.tx,
      this.currentArtifact.scope,
      this.currentArtifact.id,
      snapshotId,
    );
  }

  async commitAppliedTransaction(input: CommitPersistedEditableArtifactTransaction): Promise<void> {
    this.assertUncommitted();
    const intentBytes = validateAppliedCommit(this.currentArtifact, input);
    const receipt = input.receipt;
    const committedTransaction = input.committedTransaction;
    if (committedTransaction.modality !== receipt.modality) {
      throw new TypeError("Committed transaction modality differs from its receipt");
    }
    const authority = validateActorKey(receipt.actorKey);
    const replicaId = receipt.replicaId;
    if (
      receipt.modality === "spreadsheet" &&
      input.operations.some((operation) => operation.dot.replicaId !== replicaId)
    ) {
      throw new TypeError("One transaction may advance exactly one replica namespace");
    }
    if (receipt.previousLocalTransactionId === null) {
      if (receipt.replicaCounter !== 1) {
        throw new TypeError("A replica's first transaction must reserve counter one");
      }
      if (
        receipt.modality === "spreadsheet" &&
        !sameFrontier(receipt.resolvedCausalBase, receipt.causalBase)
      ) {
        throw new TypeError("First replica transaction must not invent a resolved predecessor");
      }
    } else {
      const predecessor = await this.findReceipt(
        receipt.actorKey,
        receipt.previousLocalTransactionId,
      );
      if (
        !predecessor ||
        predecessor.replicaId !== receipt.replicaId ||
        predecessor.replicaCounter + 1 !== receipt.replicaCounter
      ) {
        throw conflict("Previous local transaction does not match the replica counter chain");
      }
      if (predecessor.modality !== receipt.modality) {
        throw conflict("Previous local transaction belongs to another artifact modality");
      }
      if (receipt.modality === "spreadsheet") {
        if (predecessor.modality !== "spreadsheet") {
          throw conflict("Spreadsheet predecessor belongs to another modality");
        }
        const expectedResolvedBase = mergeFrontiers(
          receipt.causalBase,
          predecessor.resolvedCausalBase,
          [
            {
              replicaId: predecessor.replicaId,
              counter: predecessor.replicaCounter,
            },
          ],
        );
        if (!sameFrontier(receipt.resolvedCausalBase, expectedResolvedBase)) {
          throw new TypeError("Resolved causal base does not exactly include its predecessor dot");
        }
      }
    }
    validateTransactionOutbox(input.outbox, receipt);
    const causalBase =
      receipt.modality === "spreadsheet" ? parseFrontier(receipt.causalBase) : null;
    const resolvedCausalBase =
      receipt.modality === "spreadsheet" ? parseFrontier(receipt.resolvedCausalBase) : null;
    const resultingCausalFrontier =
      receipt.modality === "spreadsheet" ? parseFrontier(receipt.resultingCausalFrontier) : null;
    const selectiveUndoOperationIds =
      receipt.modality === "spreadsheet"
        ? parseStableIdArray(receipt.selectiveUndoOperationIds, "undo targets", 10_000)
        : null;
    const causalBaseSql = causalBase === null ? sql`null` : sql`${json(causalBase)}::jsonb`;
    const resolvedCausalBaseSql =
      resolvedCausalBase === null ? sql`null` : sql`${json(resolvedCausalBase)}::jsonb`;
    const resultingCausalFrontierSql =
      resultingCausalFrontier === null ? sql`null` : sql`${json(resultingCausalFrontier)}::jsonb`;
    const operationIdsSql =
      committedTransaction.modality === "spreadsheet"
        ? sql`${json(committedTransaction.operationIds)}::jsonb`
        : sql`null`;
    const selectiveUndoSql =
      selectiveUndoOperationIds === null
        ? sql`null`
        : sql`${json(selectiveUndoOperationIds)}::jsonb`;
    let persistedUpdatedAt = receipt.committedAt;
    try {
      await this.tx.execute(sql`
        insert into editable_artifact_transactions (
          account_id, workspace_id, artifact_id, id, modality, parent_head_sequence,
          client_transaction_id, request_hash, sequence_start, sequence_end,
          prior_state_hash,
          intent_hash, intent_byte_size, intent_bytes,
          replica_counter, previous_local_transaction_id,
          causal_base, resolved_causal_base, resulting_causal_frontier,
          state_hash, operation_count, operation_ids,
          selective_undo_targets, intent_envelope_version, intent_protocol_version,
          command_protocol_version,
          actor_kind, actor_subject_id, actor_key,
          replica_id, agent_session_id, agent_turn_id, agent_attempt_id,
          agent_generation, service_name, kernel_version, model_schema_version,
          operation_protocol_version, commit_protocol_version,
          prior_native_revision, native_revision, command_count,
          native_receipt_byte_size, native_receipt_hash, native_receipt_bytes,
          committed_transaction_byte_size,
          committed_transaction_hash, committed_transaction_bytes, committed_at
        ) values (
          ${receipt.scope.accountId}::uuid, ${receipt.scope.workspaceId}::uuid,
          ${receipt.artifactId}, ${input.serverTransactionId}, ${receipt.modality},
          ${input.expectedHeadSequence},
          ${receipt.clientTransactionId}, ${receipt.requestHash}, ${receipt.sequenceStart},
          ${receipt.sequenceEnd}, ${receipt.priorStateHash}, ${receipt.requestHash},
          ${intentBytes.byteLength},
          ${intentBytes}, ${receipt.replicaCounter},
          ${receipt.previousLocalTransactionId}, ${causalBaseSql},
          ${resolvedCausalBaseSql},
          ${resultingCausalFrontierSql}, ${receipt.stateHash},
          ${receipt.modality === "spreadsheet" ? receipt.operationCount : null},
          ${operationIdsSql}, ${selectiveUndoSql},
          ${receipt.intentEnvelopeVersion}, ${receipt.intentProtocolVersion},
          ${receipt.commandProtocolVersion},
          ${authority.kind}, ${authority.subjectId}, ${authority.key}, ${replicaId},
          ${authority.kind === "agent" ? authority.sessionId : null},
          ${authority.kind === "agent" ? authority.turnId : null},
          ${authority.kind === "agent" ? authority.attemptId : null},
          ${authority.kind === "agent" ? authority.generation : null},
          ${authority.kind === "service" ? authority.service : null},
          ${receipt.kernelVersion}, ${receipt.modelSchemaVersion},
          ${receipt.modality === "spreadsheet" ? receipt.operationProtocolVersion : null},
          ${receipt.modality === "spreadsheet" ? null : receipt.commitProtocolVersion},
          ${receipt.modality === "spreadsheet" ? null : receipt.priorNativeRevision},
          ${receipt.modality === "spreadsheet" ? null : receipt.nativeRevision},
          ${receipt.modality === "spreadsheet" ? null : receipt.commandCount},
          ${
            committedTransaction.modality === "spreadsheet"
              ? null
              : committedTransaction.nativeReceiptBytes.byteLength
          },
          ${
            committedTransaction.modality === "spreadsheet"
              ? null
              : `sha256:${createHash("sha256")
                  .update(committedTransaction.nativeReceiptBytes)
                  .digest("hex")}`
          },
          ${
            committedTransaction.modality === "spreadsheet"
              ? null
              : committedTransaction.nativeReceiptBytes
          },
          ${committedTransaction.committedTransactionBytes.byteLength},
          ${`sha256:${createHash("sha256")
            .update(committedTransaction.committedTransactionBytes)
            .digest("hex")}`},
          ${committedTransaction.committedTransactionBytes}, ${receipt.committedAt}
        )`);
      await this.tx.execute(sql`
        insert into editable_artifact_idempotency_receipts (
          account_id, workspace_id, id, artifact_id, operation_kind,
          authority_key, idempotency_key, request_hash, resource_type,
          resource_id, server_transaction_id, result, created_at
        ) values (
          ${receipt.scope.accountId}::uuid, ${receipt.scope.workspaceId}::uuid,
          ${receipt.receiptId}, ${receipt.artifactId}, 'edit', ${receipt.actorKey},
          ${receipt.clientTransactionId}, ${receipt.requestHash}, 'transaction',
          ${receipt.serverTransactionId}, ${receipt.serverTransactionId},
          '{"schemaVersion":1}'::jsonb,
          ${receipt.committedAt}
        )`);
      if (receipt.modality === "spreadsheet") {
        await this.insertOperations(input.operations);
        await this.insertUndoClaims(receipt);
      }
      await this.tx.execute(sql`
        insert into editable_artifact_sequence_checkpoints (
          account_id, workspace_id, artifact_id, head_sequence,
          modality, causal_frontier, native_revision, state_hash,
          transaction_id, created_at
        ) values (
          ${receipt.scope.accountId}::uuid, ${receipt.scope.workspaceId}::uuid,
          ${receipt.artifactId}, ${receipt.sequenceEnd}, ${receipt.modality},
          ${resultingCausalFrontierSql},
          ${receipt.modality === "spreadsheet" ? null : receipt.nativeRevision},
          ${receipt.stateHash},
          ${receipt.serverTransactionId}, ${receipt.committedAt}
        )`);
      await this.insertOutbox(input.outbox);
      const updated = await rawRows<{ id: string; updated_at: Date | string }>(
        this.tx,
        sql`
        update editable_artifacts
        set head_sequence = ${receipt.sequenceEnd},
            causal_frontier = ${resultingCausalFrontierSql},
            state_hash = ${receipt.stateHash},
            updated_at = greatest(updated_at, ${receipt.committedAt}::timestamptz)
        where account_id = ${receipt.scope.accountId}::uuid
          and workspace_id = ${receipt.scope.workspaceId}::uuid
          and id = ${receipt.artifactId}
          and head_sequence = ${input.expectedHeadSequence}
        returning id, updated_at`,
      );
      if (updated.length !== 1) throw conflict("Artifact head changed during locked commit");
      persistedUpdatedAt = iso(updated[0]!.updated_at, "artifact update time");
    } catch (error) {
      throw mapPersistenceError(error, "Editable artifact transaction commit failed");
    }
    this.currentArtifact =
      receipt.modality === "spreadsheet" && this.currentArtifact.modality === "spreadsheet"
        ? Object.freeze({
            ...this.currentArtifact,
            headSequence: receipt.sequenceEnd,
            causalFrontier: cloneFrontier(receipt.resultingCausalFrontier),
            stateHash: receipt.stateHash,
            updatedAt: persistedUpdatedAt,
          })
        : Object.freeze({
            ...this.currentArtifact,
            headSequence: receipt.sequenceEnd,
            stateHash: receipt.stateHash,
            updatedAt: persistedUpdatedAt,
          });
    this.committed = true;
  }

  async commitSnapshot(
    input: CommitPersistedEditableArtifactSnapshot,
  ): Promise<CommitPersistedEditableArtifactSnapshotResult> {
    this.assertUncommitted();
    const candidate = ownSnapshotCommit(input);
    validateSnapshotCommit(this.currentArtifact, candidate);
    const snapshot = candidate.snapshot;
    const checkpoint = await this.checkpoint(snapshot.coveredHeadSequence);
    if (
      !checkpoint ||
      checkpoint.modality !== snapshot.modality ||
      checkpoint.stateHash !== snapshot.stateHash ||
      (checkpoint.modality === "spreadsheet" && snapshot.modality === "spreadsheet"
        ? !sameFrontier(checkpoint.causalFrontier, snapshot.coveredCausalFrontier)
        : checkpoint.modality !== "spreadsheet" && snapshot.modality !== "spreadsheet"
          ? checkpoint.nativeRevision !== snapshot.nativeRevision
          : true)
    ) {
      throw conflict("Snapshot does not match an authoritative transaction boundary");
    }
    if (this.currentArtifact.currentSnapshotId) {
      const current = await this.findSnapshot(this.currentArtifact.currentSnapshotId);
      if (!current) throw corrupt("Current snapshot pointer has no immutable metadata");
      if (current.modality !== snapshot.modality) {
        throw corrupt("Current and candidate snapshots have different modalities");
      }
      if (snapshot.coveredHeadSequence <= current.coveredHeadSequence) {
        throw conflict("Snapshot publication must advance authoritative coverage");
      }
    }
    validateSnapshotOutbox(candidate.outbox, snapshot);
    const authorization = await transactionallyAuthorizeEditableArtifactActor(this.tx, {
      scope: this.currentArtifact.scope,
      artifactId: this.currentArtifact.id,
      actor: candidate.authorizationActor,
      permission: candidate.authorizationPermission ?? "manage",
    });
    if (
      !authorization.allowed ||
      authorization.revision !== candidate.expectedAuthorizationRevision
    ) {
      return Object.freeze({ kind: "authorization_stale" as const });
    }
    let persistedUpdatedAt = snapshot.publishedAt;
    try {
      const blobRefId = await this.ensureSnapshotBlobReference(snapshot);
      await insertSnapshotMetadata(this.tx, snapshot, blobRefId);
      await this.insertOutbox(candidate.outbox);
      const expectedSnapshot = candidate.expectedCurrentSnapshotId;
      const updated = await rawRows<{ id: string; updated_at: Date | string }>(
        this.tx,
        sql`
        update editable_artifacts
        set current_snapshot_id = ${snapshot.snapshotId},
            updated_at = greatest(updated_at, ${snapshot.publishedAt}::timestamptz)
        where account_id = ${snapshot.scope.accountId}::uuid
          and workspace_id = ${snapshot.scope.workspaceId}::uuid
          and id = ${snapshot.artifactId}
          and authorization_revision = ${candidate.expectedAuthorizationRevision}
          and ${
            expectedSnapshot === null
              ? sql`current_snapshot_id is null`
              : sql`current_snapshot_id = ${expectedSnapshot}`
          }
        returning id, updated_at`,
      );
      if (updated.length !== 1) throw conflict("Current snapshot changed during locked commit");
      persistedUpdatedAt = iso(updated[0]!.updated_at, "artifact update time");
    } catch (error) {
      throw mapPersistenceError(error, "Editable artifact snapshot commit failed");
    }
    this.currentArtifact = Object.freeze({
      ...this.currentArtifact,
      currentSnapshotId: snapshot.snapshotId,
      updatedAt: persistedUpdatedAt,
    });
    this.committed = true;
    return Object.freeze({ kind: "committed" as const });
  }

  private async insertOperations(
    operations: readonly PersistedEditableArtifactOperationRecord[],
  ): Promise<void> {
    for (let offset = 0; offset < operations.length; offset += 1_000) {
      const values = sql.join(
        operations.slice(offset, offset + 1_000).map((operation, chunkIndex) => {
          const operationIndex = offset + chunkIndex;
          return sql`(
            ${operation.scope.accountId}::uuid, ${operation.scope.workspaceId}::uuid,
            ${operation.artifactId}, ${operation.serverTransactionId},
            ${operation.operationId}, ${operationIndex}, ${operation.sequence},
            ${operation.dot.replicaId}, ${operation.dot.counter},
            ${operation.actorKey}, ${operation.createdAt}
          )`;
        }),
        sql`, `,
      );
      await this.tx.execute(sql`
        insert into editable_artifact_operations (
          account_id, workspace_id, artifact_id, transaction_id,
          operation_id, operation_index, sequence, dot_replica_id,
          dot_counter, actor_key, created_at
        ) values ${values}`);
    }
  }

  private async insertUndoClaims(
    receipt: Extract<PersistedEditableArtifactReceipt, { modality: "spreadsheet" }>,
  ): Promise<void> {
    for (let offset = 0; offset < receipt.selectiveUndoOperationIds.length; offset += 2_000) {
      const values = sql.join(
        receipt.selectiveUndoOperationIds.slice(offset, offset + 2_000).map(
          (target) => sql`(
            ${receipt.scope.accountId}::uuid, ${receipt.scope.workspaceId}::uuid,
            ${receipt.artifactId}, ${target}, ${receipt.serverTransactionId},
            ${receipt.committedAt}
          )`,
        ),
        sql`, `,
      );
      await this.tx.execute(sql`
        insert into editable_artifact_undo_claims (
          account_id, workspace_id, artifact_id, target_operation_id,
          claiming_transaction_id, created_at
        ) values ${values}`);
    }
  }

  private async insertOutbox(record: PersistedEditableArtifactLiveOutboxRecord): Promise<void> {
    await insertLiveOutbox(this.tx, this.currentArtifact, record);
  }

  private async ensureSnapshotBlobReference(
    snapshot: PersistedEditableArtifactSnapshotMetadata,
  ): Promise<string> {
    const rows = await rawRows<{
      id: string;
      object_reference: string;
      byte_size: string | number | bigint;
      mime_type: string;
    }>(
      this.tx,
      sql`
      select id, object_reference, byte_size, mime_type
      from editable_artifact_blob_refs
      where account_id = ${snapshot.scope.accountId}::uuid
        and workspace_id = ${snapshot.scope.workspaceId}::uuid
        and artifact_id = ${snapshot.artifactId}
        and kind = 'snapshot'
        and content_hash = ${snapshot.contentHash}
      limit 1`,
    );
    const existing = rows[0];
    if (existing) {
      if (
        existing.object_reference !== snapshot.blobReference ||
        safeInteger(existing.byte_size, "snapshot blob byte size", 1) !== snapshot.byteSize ||
        existing.mime_type !== snapshot.mimeType
      ) {
        throw conflict("Snapshot content hash is already bound to different blob facts");
      }
      return validateStableId(existing.id, "snapshot blob reference id");
    }
    await this.tx.execute(sql`
      insert into editable_artifact_blob_refs (
        account_id, workspace_id, artifact_id, id, kind, object_reference,
        byte_size, content_hash, mime_type, created_at
      ) values (
        ${snapshot.scope.accountId}::uuid, ${snapshot.scope.workspaceId}::uuid,
        ${snapshot.artifactId}, ${snapshot.snapshotId}, 'snapshot',
        ${snapshot.blobReference}, ${snapshot.byteSize}, ${snapshot.contentHash},
        ${snapshot.mimeType}, ${snapshot.publishedAt}
      )`);
    return snapshot.snapshotId;
  }

  private assertUncommitted(): void {
    if (this.committed) throw conflict("Artifact unit of work may commit exactly once");
  }
}
