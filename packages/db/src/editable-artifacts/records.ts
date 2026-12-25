import {
  COMMITTED_TRANSACTION_PROTOCOL_VERSION,
  MAX_COMMITTED_TRANSACTION_BYTES,
  MAX_COMMITTED_TRANSACTION_OPERATIONS,
  decodeCommittedTransactionSummary,
} from "@opengeni/contracts/editable-artifact-committed-transaction";
import {
  EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
  decodeEditableArtifactSerializedCommit,
} from "@opengeni/contracts/editable-artifact-serialized-commit";
import {
  EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
  type EditableArtifactImportFormulaValues,
  parseEditableArtifactImportFormulaValues,
} from "@opengeni/contracts/editable-artifacts";
import { createHash } from "node:crypto";
import { parseFrontier, parseStableIdArray, validateActorKey, validateScope } from "./actors";
import { EditableArtifactPersistenceError, corrupt } from "./errors";
import {
  artifactModality,
  assertExactKeys,
  assertSerializedColumnsAbsent,
  canonicalIsoString,
  equalByteArrays,
  isOutboxRetryErrorCode,
  isOutboxStoredDeadLetterErrorCode,
  isPlainRecord,
  iso,
  readNativeReceiptBytes,
  isImportLeftOutKind,
  safeInteger,
  serializedModality,
  validateBoundedText,
  validateCanonicalIntentBytes,
  validateClientTransactionId,
  validateHash,
  validateInteger,
  validateIntentProtocolVersion,
  validateLeaseOwner,
  validateOriginOperation,
  validateOutboxStoredErrorCode,
  validateReplicaId,
  validateStableId,
  validateTitle,
} from "./field-validation";
import { sameFrontier, sameStringArray } from "./frontiers";
import type {
  ArtifactRow,
  CommittedTransactionRow,
  CreationReceiptRow,
  OperationRow,
  OutboxRow,
  SnapshotRow,
  TransactionRow,
} from "./rows";
import type {
  PersistedEditableArtifact,
  PersistedEditableArtifactCommittedTransactionRecord,
  PersistedEditableArtifactCreationReceipt,
  PersistedEditableArtifactLiveEvent,
  PersistedEditableArtifactLiveOutboxRecord,
  PersistedEditableArtifactOperationRecord,
  PersistedEditableArtifactReceipt,
  PersistedEditableArtifactScope,
  PersistedEditableArtifactSnapshotMetadata,
} from "./types";

export function operationFromRow(row: OperationRow): PersistedEditableArtifactOperationRecord {
  const operationIndex = validateInteger(
    row.operation_index,
    "operation index",
    0,
    MAX_COMMITTED_TRANSACTION_OPERATIONS - 1,
  );
  const sequence = safeInteger(row.sequence, "operation sequence", 1);
  if (sequence <= operationIndex) {
    throw corrupt("Operation index is outside its authoritative sequence interval");
  }
  return Object.freeze({
    scope: validateScope({ accountId: row.account_id, workspaceId: row.workspace_id }),
    artifactId: validateStableId(row.artifact_id, "artifact id"),
    serverTransactionId: validateStableId(row.transaction_id, "transaction id"),
    sequence,
    actorKey: validateActorKey(row.actor_key).key,
    createdAt: iso(row.created_at, "operation creation time"),
    operationId: validateStableId(row.operation_id, "operation id"),
    dot: Object.freeze({
      replicaId: validateReplicaId(row.dot_replica_id),
      counter: safeInteger(row.dot_counter, "operation causal counter", 1),
    }),
  });
}

export function committedTransactionFromRow(
  row: CommittedTransactionRow,
  durableModality: PersistedEditableArtifact["modality"],
): PersistedEditableArtifactCommittedTransactionRecord {
  if (row.modality !== durableModality) {
    throw corrupt("Stored transaction modality differs from its durable artifact");
  }
  const bytes = new Uint8Array(row.committed_transaction_bytes);
  const declaredByteSize = validateInteger(
    row.committed_transaction_byte_size,
    "committed transaction byte size",
    1,
    MAX_COMMITTED_TRANSACTION_BYTES,
  );
  if (bytes.byteLength !== declaredByteSize) {
    throw corrupt("Canonical committed transaction size does not match its stored bytes");
  }
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  if (digest !== validateHash(row.committed_transaction_hash, "committed transaction hash")) {
    throw corrupt("Canonical committed transaction digest verification failed");
  }

  const sequenceStart = safeInteger(row.sequence_start, "transaction start sequence", 1);
  const sequenceEnd = safeInteger(row.sequence_end, "transaction end sequence", sequenceStart);
  const priorStateHash = validateHash(row.prior_state_hash, "transaction prior state hash");
  const stateHash = validateHash(row.state_hash, "transaction state hash");
  const common = {
    scope: validateScope({ accountId: row.account_id, workspaceId: row.workspace_id }),
    artifactId: validateStableId(row.artifact_id, "artifact id"),
    serverTransactionId: validateStableId(row.id, "transaction id"),
    requestHash: validateHash(row.request_hash, "transaction request hash"),
    sequenceStart,
    sequenceEnd,
    priorStateHash,
    stateHash,
    modelSchemaVersion: validateInteger(row.model_schema_version, "model schema version", 1),
    kernelVersion: validateBoundedText(
      row.kernel_version,
      "kernel version",
      EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
    ),
    committedTransactionBytes: bytes,
    committedAt: iso(row.committed_at, "transaction commit time"),
  } as const;

  if (durableModality === "spreadsheet") {
    let summary: ReturnType<typeof decodeCommittedTransactionSummary>;
    try {
      summary = decodeCommittedTransactionSummary(bytes);
    } catch (error) {
      throw new EditableArtifactPersistenceError(
        "corrupt_history",
        "Stored canonical committed transaction is not a valid OGACO002 envelope",
        { cause: error },
      );
    }
    const operationCount = validateInteger(
      row.operation_count,
      "committed transaction operation count",
      1,
      MAX_COMMITTED_TRANSACTION_OPERATIONS,
    );
    const operationIds = parseStableIdArray(
      row.operation_ids,
      "committed transaction operation ids",
      MAX_COMMITTED_TRANSACTION_OPERATIONS,
    );
    const resolvedCausalBase = parseFrontier(row.resolved_causal_base);
    const resultingCausalFrontier = parseFrontier(row.resulting_causal_frontier);
    const dot = Object.freeze({
      replicaId: validateReplicaId(row.replica_id),
      counter: safeInteger(row.replica_counter, "transaction causal counter", 1),
    });
    const operationProtocolVersion = validateInteger(
      row.operation_protocol_version,
      "transaction operation protocol version",
      COMMITTED_TRANSACTION_PROTOCOL_VERSION,
      COMMITTED_TRANSACTION_PROTOCOL_VERSION,
    );
    if (
      sequenceEnd - sequenceStart + 1 !== operationCount ||
      operationIds.length !== operationCount ||
      summary.operationIds.length !== operationCount ||
      summary.transactionId !== row.id ||
      summary.dot.replicaId !== dot.replicaId ||
      summary.dot.counter !== dot.counter ||
      summary.priorStateHash !== priorStateHash ||
      summary.stateHash !== stateHash ||
      summary.operationProtocolVersion !== operationProtocolVersion ||
      !sameStringArray(summary.operationIds, operationIds) ||
      !sameFrontier(summary.resolvedCausalBase, resolvedCausalBase) ||
      !sameFrontier(summary.resultingCausalFrontier, resultingCausalFrontier)
    ) {
      throw corrupt("Canonical committed transaction disagrees with its durable projection");
    }
    assertSerializedColumnsAbsent(row);
    return Object.freeze({
      ...common,
      modality: "spreadsheet" as const,
      dot,
      resolvedCausalBase,
      resultingCausalFrontier,
      operationIds,
      operationProtocolVersion,
    });
  }

  const modality = serializedModality(durableModality, "transaction modality");
  if (
    row.operation_count !== null ||
    row.operation_ids !== null ||
    row.operation_protocol_version !== null ||
    row.resolved_causal_base !== null ||
    row.resulting_causal_frontier !== null
  ) {
    throw corrupt("Serialized transaction contains spreadsheet projection fields");
  }
  const nativeReceiptBytes = readNativeReceiptBytes(row);
  let summary: ReturnType<typeof decodeEditableArtifactSerializedCommit>;
  try {
    summary = decodeEditableArtifactSerializedCommit(bytes, modality);
  } catch (error) {
    throw new EditableArtifactPersistenceError(
      "corrupt_history",
      "Stored canonical committed transaction is not a valid OGAST001 envelope",
      { cause: error },
    );
  }
  const commitProtocolVersion = validateInteger(
    row.commit_protocol_version,
    "serialized commit protocol version",
    EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
    EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
  );
  const priorNativeRevision = safeInteger(
    row.prior_native_revision,
    "serialized prior native revision",
  );
  const nativeRevision = safeInteger(row.native_revision, "serialized native revision");
  const commandCount = validateInteger(
    row.command_count,
    "serialized command count",
    1,
    MAX_COMMITTED_TRANSACTION_OPERATIONS,
  );
  if (
    sequenceStart !== sequenceEnd ||
    summary.commitProtocolVersion !== commitProtocolVersion ||
    summary.transactionId !== row.id ||
    summary.parentHeadSequence !== sequenceStart - 1 ||
    summary.resultHeadSequence !== sequenceEnd ||
    summary.priorNativeRevision !== priorNativeRevision ||
    summary.nativeReceipt.revision !== nativeRevision ||
    summary.nativeReceipt.commandCount !== commandCount ||
    summary.priorStateHash !== priorStateHash ||
    summary.stateHash !== stateHash ||
    summary.requestHash !== common.requestHash ||
    !equalByteArrays(summary.nativeReceiptBytes, nativeReceiptBytes)
  ) {
    throw corrupt("Canonical serialized commit disagrees with its durable projection");
  }
  return Object.freeze({
    ...common,
    modality,
    commitProtocolVersion,
    priorNativeRevision,
    nativeRevision,
    commandCount,
    nativeReceiptBytes,
  });
}

/**
 * The stored notice: the kinds of content left out, then at most one object with the cells whose
 * formula the copy does not hold. Servers that only know kinds skip the object.
 */
export function importNoticeColumn(
  source: Readonly<{
    leftOut?: readonly string[];
    formulaValues?: EditableArtifactImportFormulaValues;
  }> | null,
): readonly unknown[] | null {
  const { leftOut = [], formulaValues } = source ?? {};
  const notice = [...leftOut, ...(formulaValues ? [{ formulaValues }] : [])];
  return notice.length > 0 ? notice : null;
}

function importNotice(
  value: unknown,
): Pick<PersistedEditableArtifact, "importLeftOut" | "importFormulaValues"> {
  // A notice never keeps its artifact from opening: unreadable entries are skipped.
  const entries: unknown[] = Array.isArray(value) ? value : [];
  const kinds = entries.filter(isImportLeftOutKind).slice(0, 32);
  const formulaValues = parseEditableArtifactImportFormulaValues(
    entries.filter(isPlainRecord).find((entry) => "formulaValues" in entry)?.formulaValues,
  );
  return {
    ...(kinds.length > 0 ? { importLeftOut: Object.freeze(kinds) } : {}),
    ...(formulaValues ? { importFormulaValues: formulaValues } : {}),
  };
}

export function artifactFromRow(row: ArtifactRow): PersistedEditableArtifact {
  if (!["spreadsheet", "presentation", "document"].includes(row.modality)) {
    throw corrupt("Stored artifact modality is invalid");
  }
  if (!["active", "archived"].includes(row.lifecycle_state)) {
    throw corrupt("Stored artifact lifecycle is invalid");
  }
  validateTitle(row.title);
  const common = {
    scope: validateScope({ accountId: row.account_id, workspaceId: row.workspace_id }),
    id: validateStableId(row.id, "artifact id"),
    title: row.title,
    lifecycle: row.lifecycle_state as PersistedEditableArtifact["lifecycle"],
    authorizationRevision: safeInteger(
      row.authorization_revision,
      "artifact authorization revision",
    ),
    headSequence: safeInteger(row.head_sequence, "artifact head sequence"),
    stateHash: validateHash(row.state_hash, "artifact state hash"),
    currentSnapshotId: row.current_snapshot_id
      ? validateStableId(row.current_snapshot_id, "current snapshot id")
      : null,
    ...importNotice(row.import_left_out),
    createdAt: iso(row.created_at, "artifact creation time"),
    updatedAt: iso(row.updated_at, "artifact update time"),
  } as const;
  if (row.modality === "spreadsheet") {
    return Object.freeze({
      ...common,
      modality: "spreadsheet" as const,
      causalFrontier: parseFrontier(row.causal_frontier),
    });
  }
  if (row.causal_frontier !== null) {
    throw corrupt("Serialized artifact contains a spreadsheet causal frontier");
  }
  return Object.freeze({
    ...common,
    modality: serializedModality(row.modality, "artifact modality"),
  });
}

export function receiptFromRow(row: TransactionRow): PersistedEditableArtifactReceipt {
  const modality = artifactModality(row.modality, "receipt modality");
  const committed = committedTransactionFromRow(row, modality);
  const sequenceStart = safeInteger(row.sequence_start, "receipt start sequence", 1);
  const sequenceEnd = safeInteger(row.sequence_end, "receipt end sequence", sequenceStart);
  const common = {
    receiptId: validateStableId(row.receipt_id, "receipt id"),
    scope: validateScope({ accountId: row.account_id, workspaceId: row.workspace_id }),
    artifactId: validateStableId(row.artifact_id, "artifact id"),
    modality,
    serverTransactionId: validateStableId(row.id, "transaction id"),
    clientTransactionId: validateClientTransactionId(row.client_transaction_id),
    replicaId: validateReplicaId(row.replica_id),
    replicaCounter: safeInteger(row.replica_counter, "receipt replica counter", 1),
    previousLocalTransactionId: row.previous_local_transaction_id
      ? validateClientTransactionId(row.previous_local_transaction_id)
      : null,
    intentBytes: validateCanonicalIntentBytes(row.intent_bytes, row.request_hash),
    requestHash: validateHash(row.request_hash, "request hash"),
    actorKey: validateActorKey(row.actor_key).key,
    sequenceStart,
    sequenceEnd,
    priorStateHash: validateHash(row.prior_state_hash, "transaction prior state hash"),
    stateHash: validateHash(row.state_hash, "transaction state hash"),
    intentEnvelopeVersion: validateInteger(
      row.intent_envelope_version,
      "intent envelope version",
      1,
    ),
    intentProtocolVersion: validateIntentProtocolVersion(row.intent_protocol_version),
    commandProtocolVersion: validateInteger(
      row.command_protocol_version,
      "command protocol version",
      1,
    ),
    kernelVersion: validateBoundedText(
      row.kernel_version,
      "kernel version",
      EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
    ),
    modelSchemaVersion: validateInteger(row.model_schema_version, "model schema version", 1),
    committedAt: iso(row.committed_at, "transaction commit time"),
  } as const;
  if (
    committed.sequenceStart !== sequenceStart ||
    committed.sequenceEnd !== sequenceEnd ||
    committed.requestHash !== common.requestHash ||
    committed.priorStateHash !== common.priorStateHash ||
    committed.stateHash !== common.stateHash
  ) {
    throw corrupt("Receipt differs from its canonical committed transaction");
  }
  if (modality === "spreadsheet") {
    if (committed.modality !== "spreadsheet") {
      throw corrupt("Spreadsheet receipt resolves to a serialized commit");
    }
    const operationCount = validateInteger(
      row.operation_count,
      "operation count",
      1,
      MAX_COMMITTED_TRANSACTION_OPERATIONS,
    );
    if (sequenceEnd - sequenceStart + 1 !== operationCount) {
      throw corrupt("Receipt operation interval does not match operation count");
    }
    return Object.freeze({
      ...common,
      modality: "spreadsheet" as const,
      causalBase: parseFrontier(row.causal_base),
      resolvedCausalBase: parseFrontier(row.resolved_causal_base),
      resultingCausalFrontier: parseFrontier(row.resulting_causal_frontier),
      operationCount,
      selectiveUndoOperationIds: parseStableIdArray(
        row.selective_undo_targets,
        "undo targets",
        10_000,
      ),
      operationProtocolVersion: committed.operationProtocolVersion,
    });
  }
  if (
    committed.modality === "spreadsheet" ||
    row.causal_base !== null ||
    row.selective_undo_targets !== null
  ) {
    throw corrupt("Serialized receipt contains spreadsheet projection fields");
  }
  return Object.freeze({
    ...common,
    modality,
    commitProtocolVersion: committed.commitProtocolVersion,
    priorNativeRevision: committed.priorNativeRevision,
    nativeRevision: committed.nativeRevision,
    commandCount: committed.commandCount,
  });
}

export function creationReceiptFromRow(
  scopeInput: PersistedEditableArtifactScope,
  row: CreationReceiptRow,
): PersistedEditableArtifactCreationReceipt {
  const scope = validateScope(scopeInput);
  if (row.resource_type !== "artifact") {
    throw corrupt("Artifact creation receipt has an invalid resource type");
  }
  if (!isPlainRecord(row.result)) {
    throw corrupt("Artifact creation receipt result is invalid");
  }
  assertExactKeys(
    row.result,
    ["artifactId", "genesisSnapshotId", "schemaVersion"],
    "artifact creation receipt result",
  );
  if (row.result.schemaVersion !== 1) {
    throw corrupt("Artifact creation receipt schema version is invalid");
  }
  const artifactId = validateStableId(row.resource_id, "created artifact resource id");
  if (validateStableId(row.result.artifactId, "creation result artifact id") !== artifactId) {
    throw corrupt("Artifact creation receipt result disagrees with its resource");
  }
  return Object.freeze({
    receiptId: validateStableId(row.id, "creation receipt id"),
    scope,
    artifactId,
    operationKind: validateOriginOperation(row.operation_kind),
    authorityKey: validateActorKey(row.authority_key).key,
    idempotencyKey: validateClientTransactionId(row.idempotency_key),
    requestHash: validateHash(row.request_hash, "creation request hash"),
    genesisSnapshotId: validateStableId(
      row.result.genesisSnapshotId,
      "creation genesis snapshot id",
    ),
    createdAt: iso(row.created_at, "creation receipt time"),
  });
}

export function snapshotFromRow(row: SnapshotRow): PersistedEditableArtifactSnapshotMetadata {
  const modality = artifactModality(row.modality, "snapshot modality");
  if (row.mime_type !== "application/vnd.opengeni.editable-artifact-snapshot") {
    throw corrupt("Snapshot MIME type is invalid");
  }
  if (
    safeInteger(row.blob_byte_size, "snapshot blob byte size", 1) !==
      safeInteger(row.byte_size, "snapshot byte size", 1) ||
    validateHash(row.blob_content_hash, "snapshot blob content hash") !==
      validateHash(row.content_hash, "snapshot content hash") ||
    row.blob_mime_type !== row.mime_type
  ) {
    throw corrupt("Snapshot metadata disagrees with its immutable blob reference");
  }
  const common = {
    scope: validateScope({ accountId: row.account_id, workspaceId: row.workspace_id }),
    artifactId: validateStableId(row.artifact_id, "artifact id"),
    modality,
    snapshotId: validateStableId(row.id, "snapshot id"),
    blobReference: validateBoundedText(row.blob_reference, "snapshot blob reference", 1024),
    byteSize: safeInteger(row.byte_size, "snapshot byte size", 1),
    contentHash: validateHash(row.content_hash, "snapshot content hash"),
    mimeType: row.mime_type,
    coveredHeadSequence: safeInteger(row.covered_head_sequence, "snapshot coverage"),
    stateHash: validateHash(row.state_hash, "snapshot state hash"),
    modelSchemaVersion: validateInteger(row.model_schema_version, "model schema version", 1),
    kernelVersion: validateBoundedText(
      row.kernel_version,
      "kernel version",
      EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
    ),
    verifiedAt: iso(row.verified_at, "snapshot verification time"),
    publishedAt: iso(row.published_at, "snapshot publication time"),
  } as const;
  if (modality === "spreadsheet") {
    if (row.native_revision !== null) {
      throw corrupt("Spreadsheet snapshot contains a native revision");
    }
    return Object.freeze({
      ...common,
      modality: "spreadsheet" as const,
      coveredCausalFrontier: parseFrontier(row.covered_causal_frontier),
      operationProtocolVersion: validateInteger(
        row.operation_protocol_version,
        "operation protocol version",
        1,
      ),
      crdtStateVersion: validateInteger(row.crdt_state_version, "CRDT state version", 1),
    });
  }
  if (
    row.covered_causal_frontier !== null ||
    row.operation_protocol_version !== null ||
    row.crdt_state_version !== null
  ) {
    throw corrupt("Serialized snapshot contains spreadsheet projection fields");
  }
  return Object.freeze({
    ...common,
    modality,
    nativeRevision: safeInteger(row.native_revision, "snapshot native revision"),
  });
}

export function outboxFromRow(row: OutboxRow): PersistedEditableArtifactLiveOutboxRecord {
  const event = parseLiveEvent(row.event);
  if (!["pending", "publishing", "published", "dead_lettered"].includes(row.state)) {
    throw corrupt("Live outbox state is invalid");
  }
  const leaseOwner = row.lease_owner === null ? null : validateLeaseOwner(row.lease_owner);
  const leaseExpiresAt = row.lease_expires_at
    ? iso(row.lease_expires_at, "outbox lease expiry")
    : null;
  const publishedAt = row.published_at ? iso(row.published_at, "outbox publication time") : null;
  const deadLetteredAt = row.dead_lettered_at
    ? iso(row.dead_lettered_at, "outbox dead-letter time")
    : null;
  const nextAttemptAt = iso(row.next_attempt_at, "outbox next-attempt time");
  const lastErrorCode =
    row.last_error_code === null ? null : validateOutboxStoredErrorCode(row.last_error_code);
  if (
    (row.state === "pending" &&
      (leaseOwner !== null ||
        leaseExpiresAt !== null ||
        publishedAt !== null ||
        deadLetteredAt !== null ||
        (lastErrorCode !== null && !isOutboxRetryErrorCode(lastErrorCode)))) ||
    (row.state === "publishing" &&
      (leaseOwner === null ||
        leaseExpiresAt === null ||
        publishedAt !== null ||
        deadLetteredAt !== null ||
        (lastErrorCode !== null && !isOutboxRetryErrorCode(lastErrorCode)))) ||
    (row.state === "published" &&
      (leaseOwner !== null ||
        leaseExpiresAt !== null ||
        publishedAt === null ||
        deadLetteredAt !== null ||
        lastErrorCode !== null)) ||
    (row.state === "dead_lettered" &&
      (leaseOwner !== null ||
        leaseExpiresAt !== null ||
        publishedAt !== null ||
        deadLetteredAt === null ||
        lastErrorCode === null ||
        !isOutboxStoredDeadLetterErrorCode(lastErrorCode)))
  ) {
    throw corrupt("Live outbox state and lease facts are inconsistent");
  }
  return Object.freeze({
    outboxId: validateStableId(row.outbox_id, "outbox id"),
    event,
    state: row.state as PersistedEditableArtifactLiveOutboxRecord["state"],
    attemptCount: validateInteger(row.attempt_count, "outbox attempt count", 0, 1_000_000),
    leaseOwner,
    leaseExpiresAt,
    nextAttemptAt,
    lastErrorCode,
    publishedAt,
    deadLetteredAt,
    createdAt: iso(row.created_at, "outbox creation time"),
  });
}

export function parseLiveEvent(value: unknown): PersistedEditableArtifactLiveEvent {
  if (!isPlainRecord(value) || value.schemaVersion !== 1 || typeof value.kind !== "string") {
    throw corrupt("Live outbox event envelope is invalid");
  }
  const scope = validateScope(value.scope as PersistedEditableArtifactScope);
  const artifactId = validateStableId(value.artifactId, "event artifact id");
  const modality = artifactModality(value.modality, "event modality");
  if (value.kind === "transaction_committed") {
    assertExactKeys(
      value,
      [
        "artifactId",
        ...(modality === "spreadsheet" ? [] : ["commitProtocolVersion"]),
        "committedAt",
        "kind",
        "modality",
        ...(modality === "spreadsheet" ? ["operationProtocolVersion"] : []),
        "schemaVersion",
        "scope",
        "sequenceEnd",
        "sequenceStart",
        "serverTransactionId",
        "stateHash",
      ],
      "transaction outbox event",
    );
    const sequenceStart = validateInteger(value.sequenceStart, "event start sequence", 1);
    const sequenceEnd = validateInteger(value.sequenceEnd, "event end sequence", sequenceStart);
    const common = {
      kind: value.kind,
      schemaVersion: 1,
      scope,
      artifactId,
      modality,
      serverTransactionId: validateStableId(value.serverTransactionId, "event transaction id"),
      sequenceStart,
      sequenceEnd,
      stateHash: validateHash(value.stateHash, "event state hash"),
      committedAt: canonicalIsoString(value.committedAt, "event commit time"),
    } as const;
    return modality === "spreadsheet"
      ? Object.freeze({
          ...common,
          modality: "spreadsheet" as const,
          operationProtocolVersion: validateInteger(
            value.operationProtocolVersion,
            "event operation protocol",
            1,
          ),
        })
      : Object.freeze({
          ...common,
          modality,
          commitProtocolVersion: validateInteger(
            value.commitProtocolVersion,
            "event commit protocol",
            EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
            EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
          ),
        });
  }
  if (value.kind === "snapshot_published") {
    assertExactKeys(
      value,
      [
        "artifactId",
        "coveredHeadSequence",
        "kind",
        "modality",
        ...(modality === "spreadsheet" ? ["operationProtocolVersion"] : []),
        "publishedAt",
        "schemaVersion",
        "scope",
        "snapshotId",
        "stateHash",
      ],
      "snapshot outbox event",
    );
    const common = {
      kind: value.kind,
      schemaVersion: 1,
      scope,
      artifactId,
      modality,
      snapshotId: validateStableId(value.snapshotId, "event snapshot id"),
      coveredHeadSequence: validateInteger(value.coveredHeadSequence, "event snapshot coverage", 0),
      stateHash: validateHash(value.stateHash, "event state hash"),
      publishedAt: canonicalIsoString(value.publishedAt, "event publication time"),
    } as const;
    return modality === "spreadsheet"
      ? Object.freeze({
          ...common,
          modality: "spreadsheet" as const,
          operationProtocolVersion: validateInteger(
            value.operationProtocolVersion,
            "event operation protocol",
            1,
          ),
        })
      : Object.freeze({ ...common, modality });
  }
  throw corrupt("Live outbox event kind is invalid");
}
