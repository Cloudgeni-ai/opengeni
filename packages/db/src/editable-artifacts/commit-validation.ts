import {
  COMMITTED_TRANSACTION_PROTOCOL_VERSION,
  MAX_COMMITTED_TRANSACTION_BYTES,
  MAX_COMMITTED_TRANSACTION_OPERATIONS,
  decodeCommittedTransactionSummary,
} from "@opengeni/contracts/editable-artifact-committed-transaction";
import {
  EDITABLE_ARTIFACT_NATIVE_RECEIPT_MAX_BYTES,
  EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
  decodeEditableArtifactSerializedCommit,
} from "@opengeni/contracts/editable-artifact-serialized-commit";
import {
  EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
  EDITABLE_ARTIFACT_PRODUCT_MAX_SNAPSHOT_BYTES,
} from "@opengeni/contracts/editable-artifacts";
import { parseFrontier, parseStableIdArray, validateActorKey, validateScope } from "./actors";
import { cloneOutbox, cloneReceipt } from "./copies";
import { conflict } from "./errors";
import {
  assertExactKeys,
  canonicalIsoString,
  serializedModality,
  validateBoundedText,
  validateCanonicalIntentBytes,
  validateClientTransactionId,
  validateHash,
  validateInteger,
  validateIntentProtocolVersion,
  validateReplicaId,
  validateStableId,
} from "./field-validation";
import { causalCounter, frontierDominates, mergeFrontier, sameFrontier } from "./frontiers";
import { validateLiveTicketActor } from "./live-tickets";
import { parseLiveEvent } from "./records";
import type {
  CommitPersistedEditableArtifactSnapshot,
  CommitPersistedEditableArtifactTransaction,
  ExpectedPersistedEditableArtifactPredecessor,
  PersistedEditableArtifact,
  PersistedEditableArtifactCommittedTransactionRecord,
  PersistedEditableArtifactLiveOutboxRecord,
  PersistedEditableArtifactOperationRecord,
  PersistedEditableArtifactReceipt,
  PersistedEditableArtifactSnapshotMetadata,
  TryCommitPersistedEditableArtifactTransactionRequest,
  TryCommitPersistedEditableArtifactTransactionResult,
} from "./types";
import { equalBytes, sameStringList, isPlainRecord } from "@opengeni/contracts/values";

export function validateAppliedCommit(
  artifact: PersistedEditableArtifact,
  input: CommitPersistedEditableArtifactTransaction,
): Uint8Array {
  if (input.expectedHeadSequence !== artifact.headSequence) throw conflict("Artifact head changed");
  if (artifact.lifecycle !== "active") throw conflict("Archived artifacts cannot accept edits");
  const receipt = input.receipt;
  const intentBytes = validateReceipt(receipt, artifact);
  validateStableId(input.serverTransactionId, "transaction id");
  if (
    receipt.modality !== artifact.modality ||
    input.committedTransaction.modality !== artifact.modality ||
    receipt.serverTransactionId !== input.serverTransactionId ||
    receipt.priorStateHash !== artifact.stateHash ||
    receipt.sequenceStart !== artifact.headSequence + 1
  ) {
    throw new TypeError("Committed transaction does not extend its durable artifact head");
  }
  if (receipt.modality !== "spreadsheet") {
    if (input.operations.length !== 0 || receipt.sequenceEnd !== receipt.sequenceStart) {
      throw new TypeError("Serialized commit must advance one head without CRDT operations");
    }
    validateCommittedTransactionProjection(input.committedTransaction, receipt, input.operations);
    validateOutboxRecord(input.outbox, artifact);
    return intentBytes;
  }
  if (artifact.modality !== "spreadsheet") {
    throw new TypeError("Spreadsheet receipt cannot commit to a serialized artifact");
  }
  if (
    input.operations.length !== receipt.operationCount ||
    receipt.sequenceEnd !== artifact.headSequence + input.operations.length
  ) {
    throw new TypeError("Committed operation interval does not match its receipt");
  }
  const priorReplicaCounter = causalCounter(artifact.causalFrontier, receipt.replicaId);
  if (receipt.replicaCounter !== priorReplicaCounter + 1) {
    throw new TypeError("Receipt does not immediately advance its authoritative replica counter");
  }
  if (
    !frontierDominates(receipt.resolvedCausalBase, receipt.causalBase) ||
    !frontierDominates(artifact.causalFrontier, receipt.resolvedCausalBase)
  ) {
    throw new TypeError("Receipt resolved causal base is inconsistent with authoritative history");
  }
  const expectedResult = mergeFrontier(artifact.causalFrontier, {
    replicaId: receipt.replicaId,
    counter: receipt.replicaCounter,
  });
  if (!sameFrontier(expectedResult, receipt.resultingCausalFrontier)) {
    throw new TypeError("Receipt resulting frontier does not exactly match its transaction dot");
  }
  for (let index = 0; index < input.operations.length; index += 1) {
    const operation = input.operations[index]!;
    if (
      operation.scope.accountId !== artifact.scope.accountId ||
      operation.scope.workspaceId !== artifact.scope.workspaceId ||
      operation.artifactId !== artifact.id ||
      operation.serverTransactionId !== input.serverTransactionId ||
      operation.sequence !== receipt.sequenceStart + index ||
      operation.actorKey !== receipt.actorKey
    ) {
      throw new TypeError("Committed operation is not bound to its authoritative interval");
    }
    validateStableId(operation.operationId, "operation id");
    validateReplicaId(operation.dot.replicaId);
    validateInteger(operation.dot.counter, "operation causal counter", 1);
    if (
      operation.dot.replicaId !== receipt.replicaId ||
      operation.dot.counter !== receipt.replicaCounter
    ) {
      throw new TypeError("Operation dot must equal its atomic transaction dot");
    }
    if (
      canonicalIsoString(operation.createdAt, "operation creation time") !== receipt.committedAt
    ) {
      throw new TypeError("Operation creation time must equal its transaction commit time");
    }
  }
  validateCommittedTransactionProjection(input.committedTransaction, receipt, input.operations);
  validateOutboxRecord(input.outbox, artifact);
  return intentBytes;
}

export function validateOwnedCommitCandidate(
  input: TryCommitPersistedEditableArtifactTransactionRequest,
): void {
  if (
    input.receipt.scope.accountId !== input.scope.accountId ||
    input.receipt.scope.workspaceId !== input.scope.workspaceId ||
    input.receipt.artifactId !== input.artifactId ||
    input.receipt.serverTransactionId !== input.serverTransactionId ||
    input.receipt.requestHash !== input.requestHash
  ) {
    throw new TypeError("Optimistic commit identity does not match its durable receipt");
  }
  validateCommittedTransactionProjection(
    input.committedTransaction,
    input.receipt,
    input.operations,
  );
}

function validateCommittedTransactionProjection(
  transaction: PersistedEditableArtifactCommittedTransactionRecord,
  receipt: PersistedEditableArtifactReceipt,
  operations: readonly PersistedEditableArtifactOperationRecord[],
): void {
  if (
    transaction.modality !== receipt.modality ||
    transaction.scope.accountId !== receipt.scope.accountId ||
    transaction.scope.workspaceId !== receipt.scope.workspaceId ||
    transaction.artifactId !== receipt.artifactId ||
    transaction.serverTransactionId !== receipt.serverTransactionId ||
    transaction.requestHash !== receipt.requestHash ||
    transaction.sequenceStart !== receipt.sequenceStart ||
    transaction.sequenceEnd !== receipt.sequenceEnd ||
    transaction.priorStateHash !== receipt.priorStateHash ||
    transaction.stateHash !== receipt.stateHash ||
    transaction.modelSchemaVersion !== receipt.modelSchemaVersion ||
    transaction.kernelVersion !== receipt.kernelVersion ||
    transaction.committedAt !== receipt.committedAt
  ) {
    throw new TypeError("Canonical committed transaction disagrees with its receipt projection");
  }
  validateStableId(transaction.serverTransactionId, "committed transaction id");
  validateHash(transaction.requestHash, "committed transaction request hash");
  validateHash(transaction.priorStateHash, "committed transaction prior state hash");
  validateHash(transaction.stateHash, "committed transaction state hash");
  validateInteger(transaction.modelSchemaVersion, "committed transaction model schema version", 1);
  validateBoundedText(
    transaction.kernelVersion,
    "committed transaction kernel version",
    EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
  );
  canonicalIsoString(transaction.committedAt, "committed transaction commit time");
  if (
    !(transaction.committedTransactionBytes instanceof Uint8Array) ||
    transaction.committedTransactionBytes.byteLength < 1 ||
    transaction.committedTransactionBytes.byteLength > MAX_COMMITTED_TRANSACTION_BYTES
  ) {
    throw new TypeError("Canonical committed transaction bytes are invalid or oversized");
  }
  if (transaction.modality === "spreadsheet" && receipt.modality === "spreadsheet") {
    if (
      transaction.dot.replicaId !== receipt.replicaId ||
      transaction.dot.counter !== receipt.replicaCounter ||
      !sameFrontier(transaction.resolvedCausalBase, receipt.resolvedCausalBase) ||
      !sameFrontier(transaction.resultingCausalFrontier, receipt.resultingCausalFrontier) ||
      transaction.operationProtocolVersion !== receipt.operationProtocolVersion ||
      transaction.operationIds.length !== operations.length ||
      transaction.operationIds.some(
        (operationId, index) => operationId !== operations[index]?.operationId,
      )
    ) {
      throw new TypeError("Canonical spreadsheet commit disagrees with its receipt projection");
    }
    validateReplicaId(transaction.dot.replicaId);
    validateInteger(transaction.dot.counter, "committed transaction causal counter", 1);
    const resolvedCausalBase = parseFrontier(transaction.resolvedCausalBase);
    const resultingCausalFrontier = parseFrontier(transaction.resultingCausalFrontier);
    const operationIds = parseStableIdArray(
      transaction.operationIds,
      "committed transaction operation ids",
      MAX_COMMITTED_TRANSACTION_OPERATIONS,
    );
    validateInteger(
      transaction.operationProtocolVersion,
      "committed transaction operation protocol version",
      COMMITTED_TRANSACTION_PROTOCOL_VERSION,
      COMMITTED_TRANSACTION_PROTOCOL_VERSION,
    );
    let summary: ReturnType<typeof decodeCommittedTransactionSummary>;
    try {
      summary = decodeCommittedTransactionSummary(transaction.committedTransactionBytes);
    } catch (error) {
      throw new TypeError("Canonical committed transaction is not a valid OGACO002 envelope", {
        cause: error,
      });
    }
    if (
      summary.transactionId !== transaction.serverTransactionId ||
      summary.dot.replicaId !== transaction.dot.replicaId ||
      summary.dot.counter !== transaction.dot.counter ||
      summary.priorStateHash !== transaction.priorStateHash ||
      summary.stateHash !== transaction.stateHash ||
      summary.operationProtocolVersion !== transaction.operationProtocolVersion ||
      !sameStringList(summary.operationIds, operationIds) ||
      !sameFrontier(summary.resolvedCausalBase, resolvedCausalBase) ||
      !sameFrontier(summary.resultingCausalFrontier, resultingCausalFrontier)
    ) {
      throw new TypeError("Canonical OGACO002 bytes disagree with their durable projection");
    }
    return;
  }
  if (transaction.modality === "spreadsheet" || receipt.modality === "spreadsheet") {
    throw new TypeError("Committed transaction and receipt modalities disagree");
  }
  if (
    operations.length !== 0 ||
    transaction.sequenceStart !== transaction.sequenceEnd ||
    transaction.commitProtocolVersion !== receipt.commitProtocolVersion ||
    transaction.priorNativeRevision !== receipt.priorNativeRevision ||
    transaction.nativeRevision !== receipt.nativeRevision ||
    transaction.commandCount !== receipt.commandCount
  ) {
    throw new TypeError("Canonical serialized commit disagrees with its receipt projection");
  }
  validateInteger(
    transaction.commitProtocolVersion,
    "serialized commit protocol version",
    EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
    EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
  );
  validateInteger(transaction.priorNativeRevision, "serialized prior native revision", 0);
  validateInteger(transaction.nativeRevision, "serialized native revision", 0);
  validateInteger(
    transaction.commandCount,
    "serialized command count",
    1,
    MAX_COMMITTED_TRANSACTION_OPERATIONS,
  );
  if (
    !(transaction.nativeReceiptBytes instanceof Uint8Array) ||
    transaction.nativeReceiptBytes.byteLength < 1 ||
    transaction.nativeReceiptBytes.byteLength > EDITABLE_ARTIFACT_NATIVE_RECEIPT_MAX_BYTES
  ) {
    throw new TypeError("Serialized native receipt bytes are invalid or oversized");
  }
  let summary: ReturnType<typeof decodeEditableArtifactSerializedCommit>;
  try {
    summary = decodeEditableArtifactSerializedCommit(
      transaction.committedTransactionBytes,
      transaction.modality,
    );
  } catch (error) {
    throw new TypeError("Canonical committed transaction is not a valid OGAST001 envelope", {
      cause: error,
    });
  }
  if (
    summary.transactionId !== transaction.serverTransactionId ||
    summary.parentHeadSequence !== transaction.sequenceStart - 1 ||
    summary.resultHeadSequence !== transaction.sequenceEnd ||
    summary.priorNativeRevision !== transaction.priorNativeRevision ||
    summary.priorStateHash !== transaction.priorStateHash ||
    summary.stateHash !== transaction.stateHash ||
    summary.requestHash !== transaction.requestHash ||
    summary.nativeReceipt.revision !== transaction.nativeRevision ||
    summary.nativeReceipt.commandCount !== transaction.commandCount ||
    !equalBytes(summary.intentBytes, receipt.intentBytes) ||
    !equalBytes(summary.nativeReceiptBytes, transaction.nativeReceiptBytes)
  ) {
    throw new TypeError("Canonical OGAST001 bytes disagree with their durable projection");
  }
}

function validateReceipt(
  receipt: PersistedEditableArtifactReceipt,
  artifact: PersistedEditableArtifact,
): Uint8Array {
  validateStableId(receipt.receiptId, "receipt id");
  validateStableId(receipt.serverTransactionId, "transaction id");
  if (
    receipt.scope.accountId !== artifact.scope.accountId ||
    receipt.scope.workspaceId !== artifact.scope.workspaceId ||
    receipt.artifactId !== artifact.id ||
    receipt.modality !== artifact.modality
  )
    throw new TypeError("Receipt tenant identity does not match locked artifact");
  validateClientTransactionId(receipt.clientTransactionId);
  validateReplicaId(receipt.replicaId);
  validateInteger(receipt.replicaCounter, "receipt replica counter", 1);
  if (receipt.previousLocalTransactionId !== null) {
    validateClientTransactionId(receipt.previousLocalTransactionId);
    if (receipt.previousLocalTransactionId === receipt.clientTransactionId) {
      throw new TypeError("A transaction cannot name itself as its predecessor");
    }
  }
  const intentBytes = validateCanonicalIntentBytes(receipt.intentBytes, receipt.requestHash);
  validateHash(receipt.requestHash, "request hash");
  validateActorKey(receipt.actorKey);
  validateInteger(receipt.sequenceStart, "receipt start sequence", 1);
  validateInteger(receipt.sequenceEnd, "receipt end sequence", receipt.sequenceStart);
  validateHash(receipt.priorStateHash, "receipt prior state hash");
  validateHash(receipt.stateHash, "receipt state hash");
  validateInteger(receipt.intentEnvelopeVersion, "intent envelope version", 1, 1);
  validateIntentProtocolVersion(receipt.intentProtocolVersion);
  validateInteger(receipt.commandProtocolVersion, "command protocol version", 1);
  validateBoundedText(
    receipt.kernelVersion,
    "kernel version",
    EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
  );
  validateInteger(receipt.modelSchemaVersion, "model schema version", 1);
  canonicalIsoString(receipt.committedAt, "receipt commit time");
  if (receipt.modality === "spreadsheet") {
    validateInteger(
      receipt.operationCount,
      "receipt operation count",
      1,
      MAX_COMMITTED_TRANSACTION_OPERATIONS,
    );
    if (receipt.sequenceEnd - receipt.sequenceStart + 1 !== receipt.operationCount) {
      throw new TypeError("Receipt interval does not match operation count");
    }
    parseFrontier(receipt.causalBase);
    parseFrontier(receipt.resolvedCausalBase);
    parseFrontier(receipt.resultingCausalFrontier);
    parseStableIdArray(receipt.selectiveUndoOperationIds, "undo targets", 10_000);
    validateInteger(receipt.operationProtocolVersion, "operation protocol version", 1);
  } else {
    if (receipt.sequenceEnd !== receipt.sequenceStart) {
      throw new TypeError("Serialized receipt must advance the durable head exactly once");
    }
    validateInteger(
      receipt.commitProtocolVersion,
      "serialized commit protocol version",
      EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
      EDITABLE_ARTIFACT_SERIALIZED_COMMIT_VERSION,
    );
    validateInteger(receipt.priorNativeRevision, "serialized prior native revision", 0);
    validateInteger(receipt.nativeRevision, "serialized native revision", 0);
    validateInteger(
      receipt.commandCount,
      "serialized command count",
      1,
      MAX_COMMITTED_TRANSACTION_OPERATIONS,
    );
  }
  return intentBytes;
}

export function ownSnapshotCommit(
  input: CommitPersistedEditableArtifactSnapshot,
): CommitPersistedEditableArtifactSnapshot {
  const expectedCurrentSnapshotId =
    input.expectedCurrentSnapshotId === null
      ? null
      : validateStableId(input.expectedCurrentSnapshotId, "expected current snapshot id");
  const snapshot = ownSnapshotMetadata(input.snapshot);
  return Object.freeze({
    expectedCurrentSnapshotId,
    expectedAuthorizationRevision: validateInteger(
      input.expectedAuthorizationRevision,
      "expected snapshot authorization revision",
      0,
    ),
    authorizationActor: validateLiveTicketActor(input.authorizationActor),
    authorizationPermission: snapshotAuthorizationPermission(
      input.authorizationPermission ?? "manage",
    ),
    snapshot,
    outbox: cloneOutbox(input.outbox),
  });
}

export function ownSnapshotMetadata(
  snapshot: PersistedEditableArtifactSnapshotMetadata,
): PersistedEditableArtifactSnapshotMetadata {
  return snapshot.modality === "spreadsheet"
    ? Object.freeze({
        ...snapshot,
        scope: validateScope(snapshot.scope),
        coveredCausalFrontier: parseFrontier(snapshot.coveredCausalFrontier),
      })
    : Object.freeze({
        ...snapshot,
        scope: validateScope(snapshot.scope),
        modality: serializedModality(snapshot.modality, "snapshot modality"),
        nativeRevision: validateInteger(snapshot.nativeRevision, "snapshot native revision", 0),
      });
}

export function validateSnapshotCommit(
  artifact: PersistedEditableArtifact,
  input: Omit<CommitPersistedEditableArtifactSnapshot, "authorizationActor">,
): void {
  if (input.expectedAuthorizationRevision !== artifact.authorizationRevision) {
    throw conflict("Artifact authorization changed before snapshot publication");
  }
  if (input.expectedCurrentSnapshotId !== artifact.currentSnapshotId) {
    throw conflict("Current snapshot changed");
  }
  const snapshot = input.snapshot;
  if (
    snapshot.scope.accountId !== artifact.scope.accountId ||
    snapshot.scope.workspaceId !== artifact.scope.workspaceId ||
    snapshot.artifactId !== artifact.id ||
    snapshot.modality !== artifact.modality
  )
    throw new TypeError("Snapshot tenant identity does not match locked artifact");
  validateStableId(snapshot.snapshotId, "snapshot id");
  validateBoundedText(snapshot.blobReference, "snapshot blob reference", 1024);
  validateInteger(
    snapshot.byteSize,
    "snapshot byte size",
    1,
    EDITABLE_ARTIFACT_PRODUCT_MAX_SNAPSHOT_BYTES,
  );
  validateHash(snapshot.contentHash, "snapshot content hash");
  if (snapshot.mimeType !== "application/vnd.opengeni.editable-artifact-snapshot") {
    throw new TypeError("Snapshot MIME type is invalid");
  }
  validateInteger(snapshot.coveredHeadSequence, "snapshot coverage", 0, artifact.headSequence);
  validateHash(snapshot.stateHash, "snapshot state hash");
  validateInteger(snapshot.modelSchemaVersion, "model schema version", 1);
  validateBoundedText(
    snapshot.kernelVersion,
    "kernel version",
    EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES,
  );
  if (snapshot.modality === "spreadsheet") {
    parseFrontier(snapshot.coveredCausalFrontier);
    validateInteger(snapshot.operationProtocolVersion, "operation protocol version", 1);
    validateInteger(snapshot.crdtStateVersion, "CRDT state version", 1);
  } else {
    validateInteger(snapshot.nativeRevision, "snapshot native revision", 0);
  }
  canonicalIsoString(snapshot.verifiedAt, "snapshot verification time");
  canonicalIsoString(snapshot.publishedAt, "snapshot publication time");
  if (snapshot.verifiedAt > snapshot.publishedAt) {
    throw new TypeError("Snapshot verification time cannot follow publication time");
  }
  validateOutboxRecord(input.outbox, artifact);
}

function snapshotAuthorizationPermission(value: unknown): "manage" | "read" | "edit" {
  if (value !== "manage" && value !== "read" && value !== "edit") {
    throw new TypeError("Snapshot authorization permission is invalid");
  }
  return value;
}

export function validateGenesisCreation(
  artifact: PersistedEditableArtifact,
  snapshot: PersistedEditableArtifactSnapshotMetadata,
  outbox: PersistedEditableArtifactLiveOutboxRecord,
  operationKind: "create" | "import",
): void {
  validateSnapshotCommit(artifact, {
    expectedCurrentSnapshotId: null,
    expectedAuthorizationRevision: artifact.authorizationRevision,
    snapshot,
    outbox,
  });
  if (
    snapshot.coveredHeadSequence !== 0 ||
    (operationKind === "create" &&
      (snapshot.modality === "spreadsheet"
        ? snapshot.coveredCausalFrontier.length !== 0
        : snapshot.nativeRevision !== 0)) ||
    snapshot.stateHash !== artifact.stateHash ||
    snapshot.publishedAt !== artifact.createdAt
  ) {
    throw new TypeError("Genesis snapshot must exactly define the sequence-zero artifact state");
  }
  validateSnapshotOutbox(outbox, snapshot);
}

export function validateExpectedPredecessor(
  value: ExpectedPersistedEditableArtifactPredecessor | null,
): ExpectedPersistedEditableArtifactPredecessor | null {
  if (value === null) return null;
  if (!isPlainRecord(value)) throw new TypeError("Expected predecessor is invalid");
  assertExactKeys(
    value,
    [
      "actorKey",
      "clientTransactionId",
      "receiptId",
      "replicaCounter",
      "replicaId",
      "serverTransactionId",
    ],
    "expected predecessor",
  );
  return Object.freeze({
    receiptId: validateStableId(value.receiptId, "predecessor receipt id"),
    serverTransactionId: validateStableId(value.serverTransactionId, "predecessor transaction id"),
    actorKey: validateActorKey(value.actorKey as string).key,
    clientTransactionId: validateClientTransactionId(value.clientTransactionId),
    replicaId: validateReplicaId(value.replicaId),
    replicaCounter: validateInteger(value.replicaCounter, "predecessor replica counter", 1),
  });
}

export function predecessorMatches(
  actual: PersistedEditableArtifactReceipt | null,
  expected: ExpectedPersistedEditableArtifactPredecessor,
): boolean {
  return (
    actual !== null &&
    actual.receiptId === expected.receiptId &&
    actual.serverTransactionId === expected.serverTransactionId &&
    actual.actorKey === expected.actorKey &&
    actual.clientTransactionId === expected.clientTransactionId &&
    actual.replicaId === expected.replicaId &&
    actual.replicaCounter === expected.replicaCounter
  );
}

export function replayResult(
  receipt: PersistedEditableArtifactReceipt,
): TryCommitPersistedEditableArtifactTransactionResult {
  return Object.freeze({ kind: "replayed", receipt: cloneReceipt(receipt) });
}

export function validateOutboxRecord(
  record: PersistedEditableArtifactLiveOutboxRecord,
  artifact: PersistedEditableArtifact,
): void {
  validateStableId(record.outboxId, "outbox id");
  if (
    record.event.scope.accountId !== artifact.scope.accountId ||
    record.event.scope.workspaceId !== artifact.scope.workspaceId ||
    record.event.artifactId !== artifact.id ||
    record.event.modality !== artifact.modality
  )
    throw new TypeError("Outbox event tenant identity does not match locked artifact");
  parseLiveEvent(record.event);
  if (
    record.state !== "pending" ||
    record.attemptCount !== 0 ||
    record.leaseOwner !== null ||
    record.leaseExpiresAt !== null ||
    record.nextAttemptAt !== record.createdAt ||
    record.lastErrorCode !== null ||
    record.publishedAt !== null ||
    record.deadLetteredAt !== null
  ) {
    throw new TypeError("New outbox record must be pending and unleased");
  }
  canonicalIsoString(record.createdAt, "outbox creation time");
}

export function validateTransactionOutbox(
  record: PersistedEditableArtifactLiveOutboxRecord,
  receipt: PersistedEditableArtifactReceipt,
): void {
  if (record.event.kind !== "transaction_committed") {
    throw new TypeError("Transaction commit requires a transaction outbox event");
  }
  const event = parseLiveEvent(record.event);
  if (
    event.kind !== "transaction_committed" ||
    event.modality !== receipt.modality ||
    event.serverTransactionId !== receipt.serverTransactionId ||
    event.sequenceStart !== receipt.sequenceStart ||
    event.sequenceEnd !== receipt.sequenceEnd ||
    event.stateHash !== receipt.stateHash ||
    (event.modality === "spreadsheet" && receipt.modality === "spreadsheet"
      ? event.operationProtocolVersion !== receipt.operationProtocolVersion
      : event.modality !== "spreadsheet" && receipt.modality !== "spreadsheet"
        ? event.commitProtocolVersion !== receipt.commitProtocolVersion
        : true) ||
    event.committedAt !== receipt.committedAt ||
    record.createdAt !== receipt.committedAt
  ) {
    throw new TypeError("Transaction outbox event does not exactly describe its durable commit");
  }
}

export function validateSnapshotOutbox(
  record: PersistedEditableArtifactLiveOutboxRecord,
  snapshot: PersistedEditableArtifactSnapshotMetadata,
): void {
  if (record.event.kind !== "snapshot_published") {
    throw new TypeError("Snapshot publication requires a snapshot outbox event");
  }
  const event = parseLiveEvent(record.event);
  if (
    event.kind !== "snapshot_published" ||
    event.modality !== snapshot.modality ||
    event.snapshotId !== snapshot.snapshotId ||
    event.coveredHeadSequence !== snapshot.coveredHeadSequence ||
    event.stateHash !== snapshot.stateHash ||
    (event.modality === "spreadsheet" &&
      snapshot.modality === "spreadsheet" &&
      event.operationProtocolVersion !== snapshot.operationProtocolVersion) ||
    event.publishedAt !== snapshot.publishedAt ||
    record.createdAt !== snapshot.publishedAt
  ) {
    throw new TypeError("Snapshot outbox event does not exactly describe its durable publication");
  }
}
