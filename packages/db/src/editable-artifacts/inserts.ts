import { sql } from "drizzle-orm";
import type { Database } from "../database";
import { validateOutboxRecord } from "./commit-validation";
import { json } from "./field-validation";
import { parseLiveEvent } from "./records";
import type {
  PersistedEditableArtifact,
  PersistedEditableArtifactLiveOutboxRecord,
  PersistedEditableArtifactScope,
  PersistedEditableArtifactSnapshotMetadata,
} from "./types";

export async function insertSnapshotBlobReference(
  db: Database,
  snapshot: PersistedEditableArtifactSnapshotMetadata,
): Promise<void> {
  await db.execute(sql`
    insert into editable_artifact_blob_refs (
      account_id, workspace_id, artifact_id, id, kind, object_reference,
      byte_size, content_hash, mime_type, created_at
    ) values (
      ${snapshot.scope.accountId}::uuid, ${snapshot.scope.workspaceId}::uuid,
      ${snapshot.artifactId}, ${snapshot.snapshotId}, 'snapshot',
      ${snapshot.blobReference}, ${snapshot.byteSize}, ${snapshot.contentHash},
      ${snapshot.mimeType}, ${snapshot.publishedAt}
    )`);
}

export async function insertOriginalImportBlobReference(
  db: Database,
  scope: PersistedEditableArtifactScope,
  artifactId: string,
  source: Readonly<{
    fileId: string;
    blobRefId: string;
    blobReference: string;
    byteSize: number;
    contentHash: string;
    mimeType: string;
  }>,
  createdAt: string,
): Promise<void> {
  await db.execute(sql`
    insert into editable_artifact_blob_refs (
      account_id, workspace_id, artifact_id, id, kind, object_reference,
      byte_size, content_hash, mime_type, source_file_id, created_at
    ) values (
      ${scope.accountId}::uuid, ${scope.workspaceId}::uuid, ${artifactId},
      ${source.blobRefId}, 'original_import', ${source.blobReference},
      ${source.byteSize}, ${source.contentHash}, ${source.mimeType},
      ${source.fileId}::uuid, ${createdAt}
    )`);
}

export async function insertSnapshotMetadata(
  db: Database,
  snapshot: PersistedEditableArtifactSnapshotMetadata,
  blobRefId = snapshot.snapshotId,
): Promise<void> {
  const coveredCausalFrontierSql =
    snapshot.modality === "spreadsheet"
      ? sql`${json(snapshot.coveredCausalFrontier)}::jsonb`
      : sql`null`;
  await db.execute(sql`
    insert into editable_artifact_snapshots (
      account_id, workspace_id, artifact_id, id, modality, blob_ref_id, byte_size,
      content_hash, mime_type, covered_head_sequence, covered_causal_frontier,
      state_hash, model_schema_version, operation_protocol_version,
      kernel_version, crdt_state_version, native_revision, verified_at, published_at
    ) values (
      ${snapshot.scope.accountId}::uuid, ${snapshot.scope.workspaceId}::uuid,
      ${snapshot.artifactId}, ${snapshot.snapshotId}, ${snapshot.modality}, ${blobRefId},
      ${snapshot.byteSize}, ${snapshot.contentHash}, ${snapshot.mimeType},
      ${snapshot.coveredHeadSequence}, ${coveredCausalFrontierSql}, ${snapshot.stateHash},
      ${snapshot.modelSchemaVersion},
      ${snapshot.modality === "spreadsheet" ? snapshot.operationProtocolVersion : null},
      ${snapshot.kernelVersion},
      ${snapshot.modality === "spreadsheet" ? snapshot.crdtStateVersion : null},
      ${snapshot.modality === "spreadsheet" ? null : snapshot.nativeRevision},
      ${snapshot.verifiedAt}, ${snapshot.publishedAt}
    )`);
}

export async function insertLiveOutbox(
  db: Database,
  artifact: PersistedEditableArtifact,
  record: PersistedEditableArtifactLiveOutboxRecord,
): Promise<void> {
  validateOutboxRecord(record, artifact);
  const event = parseLiveEvent(record.event);
  await db.execute(sql`
    insert into editable_artifact_live_outbox (
      account_id, workspace_id, artifact_id, id, transaction_id, snapshot_id,
      event_kind, event, state, attempt_count, lease_owner, lease_expires_at,
      next_attempt_at, last_error_code, published_at, dead_lettered_at, created_at
    ) values (
      ${artifact.scope.accountId}::uuid, ${artifact.scope.workspaceId}::uuid,
      ${artifact.id}, ${record.outboxId},
      ${event.kind === "transaction_committed" ? event.serverTransactionId : null},
      ${event.kind === "snapshot_published" ? event.snapshotId : null},
      ${event.kind}, ${json(event)}::jsonb, ${record.state}, ${record.attemptCount},
      ${record.leaseOwner}, ${record.leaseExpiresAt}, ${record.nextAttemptAt},
      ${record.lastErrorCode}, ${record.publishedAt}, ${record.deadLetteredAt},
      ${record.createdAt}
    )`);
}
