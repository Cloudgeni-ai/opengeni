import { editableArtifactCodecFor } from "@opengeni/contracts/editable-artifact-codec-registry";
import {
  MAX_COMMITTED_TRANSACTION_BYTES,
  decodeCommittedTransactionSummary,
} from "@opengeni/contracts/editable-artifact-committed-transaction";
import { decodeEditableArtifactSerializedCommit } from "@opengeni/contracts/editable-artifact-serialized-commit";
import {
  EDITABLE_ARTIFACT_COMMAND_MAX_BYTES,
  EDITABLE_ARTIFACT_INTENT_MAX_BYTES,
  decodeEditableArtifactMutationIntent,
  hashEditableArtifactMutationIntentBytes,
} from "@opengeni/contracts/editable-artifacts";
import { EditableArtifactSyncError } from "../errors";
import type {
  EditableArtifactCausalFrontier,
  EditableArtifactCommittedTransaction,
  EditableArtifactId,
  EditableArtifactLiveLimits,
  EditableArtifactLiveMessage,
  EditableArtifactModality,
  EditableArtifactPendingTransaction,
  EditableArtifactStoredReplica,
} from "../types";
import { frontiersEqual, identifiersEqual, normalizeIdentifiers } from "./cloning";
import { asError, invalidBootstrap, invalidSequence } from "./errors";
import { MAX_FRONTIER_ACTORS, MAX_IDENTIFIER_BYTES, MAX_KERNEL_VERSION_BYTES } from "./limits";
import { compareCodeUnits } from "./ordering";
import {
  boundedNonEmpty,
  nonNegativeSafeInteger,
  positiveSafeInteger,
  positiveU16,
  requireClientTransactionId,
  requireNativeRevision,
  requireReplicaId,
  requireSha256,
  requireStableId,
  safeSequence,
} from "./values";

export function validatePendingTransaction(
  transaction: EditableArtifactPendingTransaction,
  artifactId: EditableArtifactId,
  modality: EditableArtifactModality,
  maxCommandBytes: number,
): void {
  if (transaction.artifactId !== artifactId || transaction.modality !== modality) {
    throw new TypeError("pending artifact authority mismatch");
  }
  requireClientTransactionId(transaction.clientTransactionId, "clientTransactionId");
  requireSha256(transaction.requestHash, "requestHash");
  requireReplicaId(transaction.replicaId, "replicaId");
  positiveU16(transaction.protocolVersion, "protocolVersion");
  positiveU16(transaction.modelSchemaVersion, "modelSchemaVersion");
  positiveU16(transaction.commandVersion, "commandVersion");
  positiveSafeInteger(transaction.replicaCounter, "replicaCounter");
  if (transaction.previousLocalTransactionId !== null) {
    requireClientTransactionId(
      transaction.previousLocalTransactionId,
      "previousLocalTransactionId",
    );
    if (transaction.previousLocalTransactionId === transaction.clientTransactionId) {
      throw new TypeError("a pending transaction cannot depend on itself");
    }
  }
  if (!(transaction.commandBytes instanceof Uint8Array)) {
    throw new TypeError("commandBytes must be a Uint8Array");
  }
  if (
    !(transaction.intentBytes instanceof Uint8Array) ||
    transaction.intentBytes.byteLength === 0
  ) {
    throw new TypeError("intentBytes must be a non-empty Uint8Array");
  }
  if (transaction.intentBytes.byteLength > EDITABLE_ARTIFACT_INTENT_MAX_BYTES) {
    throw new RangeError("intentBytes exceeds the configured bound");
  }
  safeSequence(transaction.observedHeadSequence, "observedHeadSequence");
  if (transaction.commandBytes.byteLength === 0) throw new TypeError("commandBytes is empty");
  if (transaction.commandBytes.byteLength > maxCommandBytes) {
    throw new RangeError("commandBytes exceeds the configured bound");
  }
  nonNegativeSafeInteger(transaction.createdAt, "createdAt");
  const intent = decodeEditableArtifactMutationIntent(transaction.intentBytes);
  if (
    intent.artifactId !== transaction.artifactId ||
    intent.clientTransactionId !== transaction.clientTransactionId ||
    intent.replicaId !== transaction.replicaId ||
    intent.replicaCounter !== transaction.replicaCounter ||
    intent.previousLocalTransactionId !== transaction.previousLocalTransactionId ||
    intent.protocolVersion !== transaction.protocolVersion ||
    intent.modelSchemaVersion !== transaction.modelSchemaVersion ||
    intent.commandProtocolVersion !== transaction.commandVersion ||
    intent.observedHeadSequence !== transaction.observedHeadSequence ||
    !bytesEqual(intent.commandBytes, transaction.commandBytes)
  ) {
    throw new TypeError("pending fields do not exactly match their canonical OGATX envelope");
  }
  editableArtifactCodecFor({
    durableModality: transaction.modality,
    modelSchemaVersion: transaction.modelSchemaVersion,
    commandProtocolVersion: transaction.commandVersion,
  }).command.assertCanonical(transaction.commandBytes);
  if (transaction.modality === "spreadsheet") {
    validateFrontier(transaction.causalBase, "causalBase");
    normalizeIdentifiers(transaction.selectiveUndoTargets, "selectiveUndoTargets");
    if (
      !identifiersEqual(intent.selectiveUndoOperationIds, transaction.selectiveUndoTargets) ||
      !frontiersEqual(intent.causalBase, transaction.causalBase)
    ) {
      throw new TypeError("spreadsheet pending causality does not match its OGATX envelope");
    }
  } else {
    requireNativeRevision(transaction.observedNativeRevision, "observedNativeRevision");
    if (intent.causalBase.length !== 0 || intent.selectiveUndoOperationIds.length !== 0) {
      throw new TypeError("serialized pending transactions cannot carry CRDT causality");
    }
  }
  if (
    hashEditableArtifactMutationIntentBytes(transaction.intentBytes) !== transaction.requestHash
  ) {
    throw new TypeError("pending requestHash does not match its canonical OGATX envelope");
  }
}

export function validateLiveLimits(limits: EditableArtifactLiveLimits): void {
  if (!limits || typeof limits !== "object" || Array.isArray(limits)) {
    throw new TypeError("live connection limits must be an object");
  }
  positiveSafeInteger(limits.maxClientFrameBytes, "limits.maxClientFrameBytes");
  nonNegativeSafeInteger(limits.maxCommandBytes, "limits.maxCommandBytes");
  nonNegativeSafeInteger(limits.maxIntentBytes, "limits.maxIntentBytes");
  nonNegativeSafeInteger(
    limits.maxCommittedTransactionBytes,
    "limits.maxCommittedTransactionBytes",
  );
  positiveSafeInteger(limits.maxSnapshotBytes, "limits.maxSnapshotBytes");
  positiveSafeInteger(limits.maxInFlightTransactions, "limits.maxInFlightTransactions");
  positiveSafeInteger(limits.maxInFlightBytes, "limits.maxInFlightBytes");
  if (
    limits.maxCommandBytes > EDITABLE_ARTIFACT_COMMAND_MAX_BYTES ||
    limits.maxIntentBytes > EDITABLE_ARTIFACT_INTENT_MAX_BYTES ||
    limits.maxCommittedTransactionBytes > MAX_COMMITTED_TRANSACTION_BYTES
  ) {
    throw new TypeError("live connection advertised incompatible protocol limits");
  }
}

type ExpectedAuthoredPending = Readonly<{
  modality: EditableArtifactModality;
  clientTransactionId: string;
  protocolVersion: number;
  modelSchemaVersion: number;
  commandVersion: number;
  replicaId: string;
  replicaCounter: number;
  previousLocalTransactionId: string | null;
  observedHeadSequence: number;
  commandBytes: Uint8Array;
  createdAt: number;
  causalBase?: EditableArtifactCausalFrontier;
  selectiveUndoTargets?: readonly string[];
}>;

export function verifyAuthoredPending(
  actual: EditableArtifactPendingTransaction,
  expected: ExpectedAuthoredPending,
): void {
  if (
    actual.modality !== expected.modality ||
    actual.clientTransactionId !== expected.clientTransactionId ||
    actual.protocolVersion !== expected.protocolVersion ||
    actual.modelSchemaVersion !== expected.modelSchemaVersion ||
    actual.commandVersion !== expected.commandVersion ||
    actual.replicaId !== expected.replicaId ||
    actual.replicaCounter !== expected.replicaCounter ||
    actual.previousLocalTransactionId !== expected.previousLocalTransactionId ||
    actual.observedHeadSequence !== expected.observedHeadSequence ||
    actual.createdAt !== expected.createdAt ||
    !bytesEqual(actual.commandBytes, expected.commandBytes)
  ) {
    throw new TypeError("worker authored a pending envelope that differs from its immutable input");
  }
  if (actual.modality === "spreadsheet") {
    if (
      expected.causalBase === undefined ||
      expected.selectiveUndoTargets === undefined ||
      !identifiersEqual(actual.selectiveUndoTargets, expected.selectiveUndoTargets)
    ) {
      throw new TypeError("worker authored invalid spreadsheet pending metadata");
    }
    requireFrontier(actual.causalBase, expected.causalBase, "authored pending");
  } else if (expected.causalBase !== undefined || expected.selectiveUndoTargets !== undefined) {
    throw new TypeError("worker authored serialized pending with spreadsheet metadata");
  }
}

export function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false;
  for (let index = 0; index < left.byteLength; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

export function validateCommittedTransaction(
  transaction: EditableArtifactCommittedTransaction,
  artifactId: EditableArtifactId,
  modality: EditableArtifactModality,
  operationProtocolVersion: number,
  maxCommittedTransactionBytes: number,
): Readonly<{
  clientTransactionId: string;
  requestHash: string;
  intentBytes: Uint8Array;
}> | null {
  if (transaction.artifactId !== artifactId || transaction.modality !== modality) {
    throw invalidSequence("transaction artifact authority mismatch");
  }
  requireStableId(transaction.transactionId, "transactionId");
  requireSha256(transaction.requestHash, "requestHash");
  requireSha256(transaction.priorStateHash, "priorStateHash");
  requireSha256(transaction.stateHash, "stateHash");
  safeSequence(transaction.startSequence, "transaction startSequence");
  safeSequence(transaction.endSequence, "transaction endSequence");
  if (transaction.startSequence < 1 || transaction.endSequence < transaction.startSequence) {
    throw invalidSequence("transaction sequence interval is invalid");
  }
  if (!(transaction.committedTransactionBytes instanceof Uint8Array)) {
    throw invalidSequence("transaction committedTransactionBytes must be a Uint8Array");
  }
  if (transaction.committedTransactionBytes.byteLength === 0) {
    throw invalidSequence("transaction committedTransactionBytes is empty");
  }
  if (transaction.committedTransactionBytes.byteLength > maxCommittedTransactionBytes) {
    throw invalidSequence("transaction committedTransactionBytes exceeds the configured bound");
  }
  if (transaction.modality === "spreadsheet") {
    if (transaction.operationProtocolVersion !== operationProtocolVersion) {
      throw new EditableArtifactSyncError(
        "unsupported_protocol",
        `transaction operation protocol ${transaction.operationProtocolVersion} is incompatible with ${operationProtocolVersion}`,
      );
    }
    validateFrontier(transaction.causalFrontier, "causalFrontier");
    let summary: ReturnType<typeof decodeCommittedTransactionSummary>;
    try {
      summary = decodeCommittedTransactionSummary(transaction.committedTransactionBytes);
    } catch (error) {
      throw invalidSequence(`invalid OGACO envelope: ${asError(error).message}`);
    }
    if (
      summary.transactionId !== transaction.transactionId ||
      summary.operationProtocolVersion !== transaction.operationProtocolVersion ||
      summary.priorStateHash !== transaction.priorStateHash ||
      summary.stateHash !== transaction.stateHash ||
      !frontiersEqual(summary.resultingCausalFrontier, transaction.causalFrontier)
    ) {
      throw invalidSequence("committed routing fields do not exactly match the OGACO envelope");
    }
    return null;
  }
  requireNativeRevision(transaction.priorNativeRevision, "transaction.priorNativeRevision");
  requireNativeRevision(transaction.nativeRevision, "transaction.nativeRevision");
  let summary: ReturnType<typeof decodeEditableArtifactSerializedCommit>;
  try {
    summary = decodeEditableArtifactSerializedCommit(
      transaction.committedTransactionBytes,
      transaction.modality,
    );
  } catch (error) {
    throw invalidSequence(`invalid OGAST envelope: ${asError(error).message}`);
  }
  if (
    summary.modality !== transaction.modality ||
    summary.transactionId !== transaction.transactionId ||
    summary.parentHeadSequence !== transaction.startSequence - 1 ||
    summary.resultHeadSequence !== transaction.endSequence ||
    summary.priorNativeRevision !== transaction.priorNativeRevision ||
    summary.nativeReceipt.revision !== transaction.nativeRevision ||
    summary.commitProtocolVersion !== transaction.commitProtocolVersion ||
    summary.priorStateHash !== transaction.priorStateHash ||
    summary.stateHash !== transaction.stateHash ||
    summary.requestHash !== transaction.requestHash ||
    summary.intent.artifactId !== transaction.artifactId
  ) {
    throw invalidSequence("committed routing fields do not exactly match the OGAST envelope");
  }
  return Object.freeze({
    clientTransactionId: summary.intent.clientTransactionId,
    requestHash: summary.requestHash,
    intentBytes: summary.intentBytes,
  });
}

export function validateSnapshot(
  snapshot: EditableArtifactStoredReplica["snapshot"],
  artifactId: EditableArtifactId,
  modality: EditableArtifactModality,
  operationProtocolVersion: number,
  snapshotVersion: number,
  modelSchemaVersion: number,
  maxSnapshotBytes: number,
): void {
  if (snapshot.artifactId !== artifactId || snapshot.modality !== modality) {
    throw invalidBootstrap("snapshot artifact authority mismatch");
  }
  safeSequence(snapshot.sequence, "snapshot sequence");
  requireSha256(snapshot.stateHash, "snapshot.stateHash");
  requireSha256(snapshot.digest, "snapshot.digest");
  boundedNonEmpty(snapshot.kernelVersion, "snapshot.kernelVersion", MAX_KERNEL_VERSION_BYTES);
  positiveSafeInteger(snapshot.modelSchemaVersion, "snapshot.modelSchemaVersion");
  if (snapshot.modality === "spreadsheet") {
    validateFrontier(snapshot.causalFrontier, "snapshot.causalFrontier");
    if (
      snapshot.operationProtocolVersion !== operationProtocolVersion ||
      snapshot.snapshotVersion !== snapshotVersion
    ) {
      throw new EditableArtifactSyncError(
        "unsupported_protocol",
        `snapshot operation/state versions ${snapshot.operationProtocolVersion}/${snapshot.snapshotVersion} are incompatible with ${operationProtocolVersion}/${snapshotVersion}`,
      );
    }
  } else {
    requireNativeRevision(snapshot.nativeRevision, "snapshot.nativeRevision");
  }
  if (snapshot.modelSchemaVersion !== modelSchemaVersion) {
    throw new EditableArtifactSyncError(
      "unsupported_protocol",
      `snapshot schema ${snapshot.modelSchemaVersion} is incompatible with ${modelSchemaVersion}`,
    );
  }
  if (!(snapshot.bytes instanceof Uint8Array)) {
    throw invalidBootstrap("snapshot bytes must be a Uint8Array");
  }
  if (snapshot.bytes.byteLength === 0) throw invalidBootstrap("snapshot bytes is empty");
  if (snapshot.bytes.byteLength > maxSnapshotBytes) {
    throw invalidBootstrap("snapshot bytes exceeds the configured bound");
  }
}

export function validateFrontier(frontier: EditableArtifactCausalFrontier, label: string): void {
  if (!Array.isArray(frontier)) throw new TypeError(`${label} must be an array`);
  if (frontier.length > MAX_FRONTIER_ACTORS) {
    throw new RangeError(`${label} exceeds ${MAX_FRONTIER_ACTORS} actors`);
  }
  let previous: string | null = null;
  for (const [index, entry] of frontier.entries()) {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      Object.getPrototypeOf(entry) !== Object.prototype
    ) {
      throw new TypeError(`${label}[${index}] must be a plain object`);
    }
    requireReplicaId(entry.replicaId, `${label}[${index}].replicaId`);
    positiveSafeInteger(entry.counter, `${label}[${index}].counter`);
    if (previous !== null && compareCodeUnits(previous, entry.replicaId) >= 0) {
      throw new TypeError(`${label} must be strictly sorted and duplicate-free`);
    }
    previous = entry.replicaId;
  }
}

export function validateLiveMessage(
  message: EditableArtifactLiveMessage,
  artifactId: EditableArtifactId,
  modality: EditableArtifactModality,
  operationProtocolVersion: number,
  maxCommittedTransactionBytes: number,
): void {
  if (!message || typeof message !== "object") {
    throw invalidSequence("live message must be an object");
  }
  if (message.type === "transaction.committed") {
    validateCommittedTransaction(
      message.transaction,
      artifactId,
      modality,
      operationProtocolVersion,
      maxCommittedTransactionBytes,
    );
    return;
  }
  if (message.type === "head") {
    if (message.artifactId !== artifactId) {
      throw invalidSequence("live head belongs to another artifact");
    }
    safeSequence(message.headSequence, "live headSequence");
    return;
  }
  if (message.type === "authorization") {
    if (message.artifactId !== artifactId) {
      throw invalidSequence("live authorization belongs to another artifact");
    }
    if (typeof message.writable !== "boolean") {
      throw invalidSequence("live authorization writable must be boolean");
    }
    return;
  }
  if (message.type === "resync_required") {
    if (message.artifactId !== artifactId) {
      throw invalidSequence("live resync belongs to another artifact");
    }
    boundedNonEmpty(message.reason, "live resync reason", 8 * 1024);
    return;
  }
  throw invalidSequence("live message type is unsupported");
}

export function estimateLiveMessageBytes(message: EditableArtifactLiveMessage): number {
  if (message.type === "transaction.committed") {
    return estimateCommittedTransactionBytes(message.transaction);
  }
  if (message.type === "resync_required") {
    return new TextEncoder().encode(message.reason).byteLength + 128;
  }
  return 96;
}

export function estimateCommittedTransactionBytes(
  transaction: EditableArtifactCommittedTransaction,
): number {
  return (
    transaction.committedTransactionBytes.byteLength +
    512 +
    (transaction.modality === "spreadsheet"
      ? transaction.causalFrontier.length * (MAX_IDENTIFIER_BYTES + 16)
      : 32)
  );
}

export function requireStateHash(actual: string, expected: string, source: string): void {
  if (actual !== expected) {
    throw new EditableArtifactSyncError(
      "authored_causal_mismatch",
      `${source} produced state hash ${actual}; expected ${expected}`,
      { retryable: true, requiresSnapshot: true },
    );
  }
}

export function requireDigest(actual: string, expected: string, source: string): void {
  requireSha256(actual, `${source} computed digest`);
  if (actual !== expected) {
    throw new EditableArtifactSyncError(
      "byte_corruption",
      `${source} bytes produced digest ${actual}; expected ${expected}`,
      { retryable: true, requiresSnapshot: true },
    );
  }
}

export function requireFrontier(
  actual: EditableArtifactCausalFrontier,
  expected: EditableArtifactCausalFrontier,
  source: string,
): void {
  if (
    actual.length !== expected.length ||
    actual.some(
      (entry, index) =>
        entry.replicaId !== expected[index]?.replicaId ||
        entry.counter !== expected[index]?.counter,
    )
  ) {
    throw new EditableArtifactSyncError(
      "authored_causal_mismatch",
      `${source} causal frontier does not match the authoritative barrier`,
      { retryable: true, requiresSnapshot: true },
    );
  }
}
