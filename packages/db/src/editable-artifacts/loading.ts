import { sql } from "drizzle-orm";
import { type Database, rawRows } from "../database";
import { validateStableId } from "./field-validation";
import { operationFromRow, receiptFromRow, snapshotFromRow } from "./records";
import type {
  ArtifactRow,
  CommittedTransactionRow,
  OperationRow,
  SnapshotRow,
  TransactionRow,
} from "./rows";
import type {
  PersistedEditableArtifactCommittedTransactionRecord,
  PersistedEditableArtifactLiveCommittedTransaction,
  PersistedEditableArtifactReceipt,
  PersistedEditableArtifactScope,
  PersistedEditableArtifactSnapshotMetadata,
  PersistedEditableArtifactTransactionUndoBasis,
} from "./types";

export async function loadArtifactRow(
  db: Database,
  scope: PersistedEditableArtifactScope,
  artifactId: string,
  forUpdate: boolean,
): Promise<ArtifactRow | null> {
  const rows = await rawRows<ArtifactRow>(
    db,
    sql`
    select account_id, workspace_id, id, modality, title, lifecycle_state,
      authorization_revision, head_sequence, causal_frontier, state_hash, current_snapshot_id,
      import_left_out, created_at, updated_at
    from editable_artifacts
    where account_id = ${scope.accountId}::uuid
      and workspace_id = ${scope.workspaceId}::uuid
      and id = ${artifactId}
    ${forUpdate ? sql`for update` : sql``}
    limit 1`,
  );
  return rows[0] ?? null;
}

export async function loadSnapshotMetadata(
  db: Database,
  scope: PersistedEditableArtifactScope,
  artifactId: string,
  snapshotId: string,
): Promise<PersistedEditableArtifactSnapshotMetadata | null> {
  const rows = await rawRows<SnapshotRow>(
    db,
    sql`
    select s.account_id, s.workspace_id, s.artifact_id, s.id,
      s.modality,
      b.object_reference as blob_reference, b.byte_size as blob_byte_size,
      b.content_hash as blob_content_hash, b.mime_type as blob_mime_type,
      s.byte_size, s.content_hash, s.mime_type, s.covered_head_sequence,
      s.covered_causal_frontier, s.state_hash, s.model_schema_version,
      s.operation_protocol_version, s.kernel_version, s.crdt_state_version,
      s.native_revision,
      s.verified_at, s.published_at
    from editable_artifact_snapshots s
    join editable_artifact_blob_refs b
      on b.account_id = s.account_id
     and b.workspace_id = s.workspace_id
     and b.artifact_id = s.artifact_id
     and b.id = s.blob_ref_id
    where s.account_id = ${scope.accountId}::uuid
      and s.workspace_id = ${scope.workspaceId}::uuid
      and s.artifact_id = ${artifactId}
      and s.id = ${snapshotId}
    limit 1`,
  );
  return rows[0] ? snapshotFromRow(rows[0]) : null;
}

const committedTransactionColumns = sql`
  account_id, workspace_id, artifact_id, id, request_hash,
  modality, sequence_start, sequence_end, prior_state_hash, state_hash,
  replica_id, replica_counter, resolved_causal_base, resulting_causal_frontier,
  operation_count, operation_ids, operation_protocol_version, model_schema_version,
  commit_protocol_version, prior_native_revision, native_revision, command_count,
  native_receipt_byte_size, native_receipt_hash, native_receipt_bytes,
  kernel_version, committed_transaction_byte_size, committed_transaction_hash,
  committed_transaction_bytes, committed_at`;

export async function loadCommittedTransactionRows(
  db: Database,
  scope: PersistedEditableArtifactScope,
  artifactId: string,
  after: number,
  through: number,
  maxCount: number,
): Promise<readonly CommittedTransactionRow[]> {
  return await rawRows<CommittedTransactionRow>(
    db,
    sql`select ${committedTransactionColumns}
      from editable_artifact_transactions
      where account_id = ${scope.accountId}::uuid
        and workspace_id = ${scope.workspaceId}::uuid
        and artifact_id = ${artifactId}
        and sequence_start > ${after}
        and sequence_end <= ${through}
      order by sequence_start
      limit ${maxCount}`,
  );
}

export async function loadCommittedTransactionRowsById(
  db: Database,
  scope: PersistedEditableArtifactScope,
  artifactId: string,
  transactionId: string,
): Promise<readonly CommittedTransactionRow[]> {
  return await rawRows<CommittedTransactionRow>(
    db,
    sql`select ${committedTransactionColumns}
      from editable_artifact_transactions
      where account_id = ${scope.accountId}::uuid
        and workspace_id = ${scope.workspaceId}::uuid
        and artifact_id = ${artifactId}
        and id = ${transactionId}
      limit 1`,
  );
}

export function liveTransactionFromCommitted(
  transaction: PersistedEditableArtifactCommittedTransactionRecord,
): PersistedEditableArtifactLiveCommittedTransaction {
  const common = {
    artifactId: transaction.artifactId,
    transactionId: transaction.serverTransactionId,
    requestHash: transaction.requestHash,
    startSequence: transaction.sequenceStart,
    endSequence: transaction.sequenceEnd,
    priorStateHash: transaction.priorStateHash,
    stateHash: transaction.stateHash,
    committedTransactionBytes: transaction.committedTransactionBytes.slice(),
  } as const;
  return transaction.modality === "spreadsheet"
    ? Object.freeze({
        ...common,
        modality: transaction.modality,
        causalFrontier: transaction.resultingCausalFrontier,
        operationProtocolVersion: transaction.operationProtocolVersion,
      })
    : Object.freeze({
        ...common,
        modality: transaction.modality,
        priorNativeRevision: transaction.priorNativeRevision,
        nativeRevision: transaction.nativeRevision,
        commitProtocolVersion: transaction.commitProtocolVersion,
      });
}

export async function loadReceipt(
  db: Database,
  scope: PersistedEditableArtifactScope,
  artifactId: string,
  actorKey: string,
  clientTransactionId: string,
): Promise<PersistedEditableArtifactReceipt | null> {
  const rows = await rawRows<TransactionRow>(
    db,
    sql`
    select
      t.account_id, t.workspace_id, t.artifact_id, t.id,
      t.modality, r.id as receipt_id, t.client_transaction_id, t.replica_id,
      t.replica_counter, t.previous_local_transaction_id, t.intent_bytes,
      r.request_hash, t.actor_key,
      t.sequence_start, t.sequence_end, t.prior_state_hash, t.causal_base,
      t.resolved_causal_base, t.resulting_causal_frontier,
      t.state_hash, t.operation_count, t.operation_ids,
      t.selective_undo_targets, t.intent_envelope_version,
      t.intent_protocol_version, t.command_protocol_version,
      t.kernel_version, t.model_schema_version,
      t.operation_protocol_version, t.commit_protocol_version,
      t.prior_native_revision, t.native_revision, t.command_count,
      t.native_receipt_byte_size, t.native_receipt_hash, t.native_receipt_bytes,
      t.committed_transaction_byte_size, t.committed_transaction_hash,
      t.committed_transaction_bytes, t.committed_at
    from editable_artifact_idempotency_receipts r
    join editable_artifact_transactions t
      on t.account_id = r.account_id
     and t.workspace_id = r.workspace_id
     and t.artifact_id = r.artifact_id
     and t.id = r.server_transaction_id
     and t.actor_key_digest = r.authority_key_digest
     and t.actor_key = r.authority_key
     and t.client_transaction_id = r.idempotency_key
     and t.request_hash = r.request_hash
    where r.account_id = ${scope.accountId}::uuid
      and r.workspace_id = ${scope.workspaceId}::uuid
      and r.artifact_id = ${artifactId}
      and r.operation_kind = 'edit'
      and r.authority_key_digest = sha256(convert_to(${actorKey}, 'UTF8'))
      and r.authority_key = ${actorKey}
      and r.idempotency_key = ${clientTransactionId}
    limit 1`,
  );
  return rows[0] ? receiptFromRow(rows[0]) : null;
}

export async function loadUndoBasis(
  db: Database,
  scope: PersistedEditableArtifactScope,
  artifactId: string,
  operationIds: readonly string[],
): Promise<readonly PersistedEditableArtifactTransactionUndoBasis[]> {
  if (operationIds.length === 0) return Object.freeze([]);
  const operationRows: OperationRow[] = [];
  const claimByOperationId = new Map<string, string>();
  for (let offset = 0; offset < operationIds.length; offset += 1_000) {
    const chunk = operationIds.slice(offset, offset + 1_000);
    const identifiers = sql.join(
      chunk.map((operationId) => sql`${operationId}`),
      sql`, `,
    );
    operationRows.push(
      ...(await rawRows<OperationRow>(
        db,
        sql`
        select account_id, workspace_id, artifact_id, transaction_id,
          operation_id, operation_index, sequence, dot_replica_id,
          dot_counter, actor_key, created_at
        from editable_artifact_operations
        where account_id = ${scope.accountId}::uuid
          and workspace_id = ${scope.workspaceId}::uuid
          and artifact_id = ${artifactId}
          and operation_id in (${identifiers})
        order by sequence`,
      )),
    );
    const claims = await rawRows<{
      target_operation_id: string;
      claiming_transaction_id: string;
    }>(
      db,
      sql`
      select target_operation_id, claiming_transaction_id
      from editable_artifact_undo_claims
      where account_id = ${scope.accountId}::uuid
        and workspace_id = ${scope.workspaceId}::uuid
        and artifact_id = ${artifactId}
        and target_operation_id in (${identifiers})`,
    );
    for (const claim of claims) {
      claimByOperationId.set(
        validateStableId(claim.target_operation_id, "undo target operation id"),
        validateStableId(claim.claiming_transaction_id, "claiming transaction id"),
      );
    }
  }
  const operationById = new Map(
    operationRows.map(operationFromRow).map((operation) => [operation.operationId, operation]),
  );
  return Object.freeze(
    operationIds.map((operationId) =>
      Object.freeze({
        operationId,
        operation: operationById.get(operationId) ?? null,
        claimedBy: claimByOperationId.get(operationId) ?? null,
      }),
    ),
  );
}

export async function anyUndoTargetClaimed(
  db: Database,
  scope: PersistedEditableArtifactScope,
  artifactId: string,
  operationIds: readonly string[],
): Promise<boolean> {
  for (let offset = 0; offset < operationIds.length; offset += 2_000) {
    const identifiers = sql.join(
      operationIds.slice(offset, offset + 2_000).map((operationId) => sql`${operationId}`),
      sql`, `,
    );
    const rows = await rawRows<{ claimed: boolean }>(
      db,
      sql`select exists (
        select 1
        from editable_artifact_undo_claims
        where account_id = ${scope.accountId}::uuid
          and workspace_id = ${scope.workspaceId}::uuid
          and artifact_id = ${artifactId}
          and target_operation_id in (${identifiers})
      ) as claimed`,
    );
    if (rows[0]?.claimed === true) return true;
  }
  return false;
}
