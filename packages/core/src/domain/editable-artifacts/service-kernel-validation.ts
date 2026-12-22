import { editableArtifactCodecFor } from "@opengeni/contracts/editable-artifact-codec-registry";
import {
  COMMITTED_TRANSACTION_PROTOCOL_VERSION,
  MAX_COMMITTED_TRANSACTION_BYTES,
  MAX_COMMITTED_TRANSACTION_OPERATIONS,
  decodeCommittedTransactionSummary,
} from "@opengeni/contracts/editable-artifact-committed-transaction";
import {
  decodeEditableArtifactSerializedCommit,
  encodeEditableArtifactSerializedCommit,
} from "@opengeni/contracts/editable-artifact-serialized-commit";
import { EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES } from "@opengeni/contracts/editable-artifacts";
import {
  EditableArtifactCausalChainError,
  EditableArtifactInvalidRequestError,
  EditableArtifactKernelContractError,
} from "./errors";
import type { AuthoritativeEditableArtifactKernelPort } from "./ports";
import {
  type EditableArtifact,
  type EditableArtifactActor,
  type EditableArtifactKernelOperation,
  type EditableArtifactMutationIntent,
  type EditableArtifactReceipt,
  type EditableArtifactSerialized,
  type EditableArtifactSpreadsheet,
  type ValidatedEditableArtifactMutationIntent,
  assertBoundedKernelVersion,
  assertNonnegativeSafeInteger,
  assertPositiveSafeInteger,
  causalFrontiersEqual,
  editableArtifactCausalFrontier,
  editableArtifactOperationId,
  editableArtifactReplicaId,
  editableArtifactStateHash,
  editableArtifactTransactionId,
  mergeCausalFrontiers,
} from "./types";

export const EDITABLE_ARTIFACT_MAX_OPERATIONS_PER_TRANSACTION =
  MAX_COMMITTED_TRANSACTION_OPERATIONS;

export const EDITABLE_ARTIFACT_MAX_OPERATION_BYTES_PER_TRANSACTION =
  MAX_COMMITTED_TRANSACTION_BYTES;

/** Canonical OGACO envelope bound. Kept as an alias for existing consumers. */
export const EDITABLE_ARTIFACT_MAX_COMMITTED_TRANSACTION_BYTES =
  EDITABLE_ARTIFACT_MAX_OPERATION_BYTES_PER_TRANSACTION;

export const EDITABLE_ARTIFACT_OPERATION_PROTOCOL_VERSION = COMMITTED_TRANSACTION_PROTOCOL_VERSION;

export function validateIntentCommands(
  artifact: EditableArtifact,
  intent: ValidatedEditableArtifactMutationIntent,
): void {
  try {
    const descriptor = editableArtifactCodecFor({
      durableModality: artifact.modality,
      modelSchemaVersion: intent.modelSchemaVersion,
      commandProtocolVersion: intent.commandProtocolVersion,
    });
    descriptor.command.assertCanonical(intent.commandBytes);
    const decoded = descriptor.command.decode(intent.commandBytes);
    if (artifact.modality !== "spreadsheet" && commandCount(decoded) < 1) {
      throw new TypeError("serialized command batch must not be empty");
    }
  } catch (error) {
    throw new EditableArtifactInvalidRequestError(
      `Mutation commands are incompatible with the durable ${artifact.modality} artifact: ${
        error instanceof Error ? error.message : "invalid command envelope"
      }`,
    );
  }
}

function commandCount(value: unknown): number {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError("command decoder returned an invalid batch");
  }
  const descriptor = Object.getOwnPropertyDescriptor(value, "commands");
  if (!descriptor || !("value" in descriptor) || !Array.isArray(descriptor.value)) {
    throw new TypeError("command decoder returned an invalid batch");
  }
  return descriptor.value.length;
}

export function validateSerializedPredecessor(
  predecessor: EditableArtifactReceipt | null,
  replicaId: EditableArtifactReceipt["replicaId"],
  intent: ValidatedEditableArtifactMutationIntent,
  modality: "document" | "presentation",
): void {
  if (intent.previousLocalTransactionId === null) {
    if (intent.replicaCounter !== 1) {
      throw new EditableArtifactCausalChainError(
        "Only a replica's first transaction may omit its local predecessor",
      );
    }
    return;
  }
  if (!predecessor) {
    throw new EditableArtifactCausalChainError("Previous local transaction is not committed yet");
  }
  if (
    predecessor.modality !== modality ||
    predecessor.replicaId !== replicaId ||
    predecessor.replicaCounter + 1 !== intent.replicaCounter
  ) {
    throw new EditableArtifactCausalChainError(
      "Previous local transaction does not match this serialized replica chain",
    );
  }
}

export function serializedBasisNativeRevision(
  state: Extract<
    import("./ports").EditableArtifactKernelState,
    { modality: "document" | "presentation" }
  >,
  artifact: EditableArtifactSerialized,
): number {
  if (
    state.modality !== artifact.modality ||
    state.artifact.id !== artifact.id ||
    state.artifact.stateHash !== artifact.stateHash ||
    state.artifact.headSequence !== artifact.headSequence
  ) {
    throw new Error("Serialized kernel basis disagrees with its artifact head");
  }
  let headSequence = 0;
  assertNonnegativeSafeInteger(state.baseNativeRevision, "serialized kernel base native revision");
  let nativeRevision = state.baseNativeRevision;
  let stateHash: EditableArtifact["stateHash"];
  if (state.snapshot) {
    if (
      state.snapshot.modality !== artifact.modality ||
      state.snapshot.artifactId !== artifact.id
    ) {
      throw new Error("Serialized snapshot basis has the wrong modality or identity");
    }
    if (state.snapshot.nativeRevision !== state.baseNativeRevision) {
      throw new Error("Serialized snapshot disagrees with its native revision checkpoint");
    }
    headSequence = state.snapshot.coveredHeadSequence;
    stateHash = state.snapshot.stateHash;
  } else {
    stateHash = state.committedTransactionTail[0]?.priorStateHash ?? artifact.stateHash;
  }
  for (const committed of state.committedTransactionTail) {
    if (
      committed.modality !== artifact.modality ||
      committed.sequenceStart !== headSequence + 1 ||
      committed.sequenceEnd !== committed.sequenceStart ||
      committed.priorNativeRevision !== nativeRevision ||
      committed.priorStateHash !== stateHash
    ) {
      throw new Error("Serialized transaction tail is not contiguous with its snapshot");
    }
    headSequence = committed.sequenceEnd;
    nativeRevision = committed.nativeRevision;
    stateHash = committed.stateHash;
  }
  if (headSequence !== artifact.headSequence || stateHash !== artifact.stateHash) {
    throw new Error("Serialized kernel basis does not reconstruct its artifact head");
  }
  return nativeRevision;
}

export function validateSerializedKernelResult(input: {
  artifact: EditableArtifactSerialized;
  intent: ValidatedEditableArtifactMutationIntent;
  intentBytes: Uint8Array;
  requestHash: EditableArtifactReceipt["requestHash"];
  serverTransactionId: EditableArtifactReceipt["serverTransactionId"];
  priorNativeRevision: number;
  result: Awaited<ReturnType<AuthoritativeEditableArtifactKernelPort["applyTransaction"]>>;
}): {
  committedTransactionBytes: Uint8Array;
  nativeReceiptBytes: Uint8Array;
  nativeRevision: number;
  commandCount: number;
  stateHash: EditableArtifact["stateHash"];
  kernelVersion: string;
  modelSchemaVersion: number;
} {
  const { artifact, intent, result } = input;
  if (result.modality !== artifact.modality) {
    throw new EditableArtifactKernelContractError(
      "Kernel result modality does not match the durable artifact",
    );
  }
  if (!(result.nativeReceiptBytes instanceof Uint8Array)) {
    throw new EditableArtifactKernelContractError(
      "Kernel returned an invalid native serialized receipt",
    );
  }
  assertPositiveSafeInteger(result.modelSchemaVersion, "kernel model schema version");
  if (result.modelSchemaVersion !== intent.modelSchemaVersion) {
    throw new EditableArtifactKernelContractError(
      "Kernel result model schema does not match the canonical intent",
    );
  }
  try {
    assertBoundedKernelVersion(result.kernelVersion);
  } catch {
    throw new EditableArtifactKernelContractError(
      `Kernel version must contain 1-${EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES} well-formed UTF-8 bytes`,
    );
  }
  const stateHash = editableArtifactStateHash(result.resultingStateHash);
  const committedTransactionBytes = encodeEditableArtifactSerializedCommit({
    modality: artifact.modality,
    transactionId: input.serverTransactionId,
    parentHeadSequence: artifact.headSequence,
    resultHeadSequence: artifact.headSequence + 1,
    priorNativeRevision: input.priorNativeRevision,
    priorStateHash: artifact.stateHash,
    stateHash,
    intentBytes: input.intentBytes,
    nativeReceiptBytes: result.nativeReceiptBytes,
  });
  const summary = decodeEditableArtifactSerializedCommit(
    committedTransactionBytes,
    artifact.modality,
  );
  if (summary.requestHash !== input.requestHash) {
    throw new EditableArtifactKernelContractError(
      "Serialized commit does not bind the exact verified request hash",
    );
  }
  return Object.freeze({
    committedTransactionBytes,
    nativeReceiptBytes: summary.nativeReceiptBytes.slice(),
    nativeRevision: summary.nativeReceipt.revision,
    commandCount: summary.nativeReceipt.commandCount,
    stateHash,
    kernelVersion: result.kernelVersion,
    modelSchemaVersion: result.modelSchemaVersion,
  });
}

export function validateKernelResult(
  artifact: EditableArtifactSpreadsheet,
  actor: EditableArtifactActor,
  intent: EditableArtifactMutationIntent,
  resolvedCausalBase: EditableArtifactSpreadsheet["causalFrontier"],
  result: Awaited<ReturnType<AuthoritativeEditableArtifactKernelPort["applyTransaction"]>>,
): {
  committedTransactionBytes: Uint8Array;
  serverTransactionId: EditableArtifactReceipt["serverTransactionId"];
  dot: EditableArtifactKernelOperation["dot"];
  operationIds: readonly EditableArtifactKernelOperation["operationId"][];
  priorStateHash: EditableArtifact["stateHash"];
  resultingCausalFrontier: EditableArtifactSpreadsheet["causalFrontier"];
  stateHash: EditableArtifact["stateHash"];
  kernelVersion: string;
  modelSchemaVersion: number;
  operationProtocolVersion: number;
} {
  if (result.modality !== "spreadsheet") {
    throw new EditableArtifactKernelContractError(
      "Kernel result modality does not match the durable spreadsheet",
    );
  }
  if (
    !(result.committedTransactionBytes instanceof Uint8Array) ||
    result.committedTransactionBytes.byteLength < 1 ||
    result.committedTransactionBytes.byteLength > EDITABLE_ARTIFACT_MAX_COMMITTED_TRANSACTION_BYTES
  ) {
    throw new EditableArtifactKernelContractError(
      "Authoritative kernel returned an invalid canonical OGACO envelope",
    );
  }
  // There is one source of truth: metadata is inspected from the exact whole
  // Rust-authored envelope. A separately supplied host summary could otherwise
  // disagree with the bytes ultimately persisted and replayed.
  const summary = decodeCommittedTransactionSummary(result.committedTransactionBytes);
  if (
    summary.operationIds.length < 1 ||
    summary.operationIds.length > EDITABLE_ARTIFACT_MAX_OPERATIONS_PER_TRANSACTION
  ) {
    throw new EditableArtifactKernelContractError(
      "Authoritative kernel returned an invalid operation count",
    );
  }
  if (summary.operationProtocolVersion !== EDITABLE_ARTIFACT_OPERATION_PROTOCOL_VERSION) {
    throw new EditableArtifactKernelContractError(
      "Authoritative kernel returned an unsupported operation protocol version",
    );
  }
  assertPositiveSafeInteger(result.modelSchemaVersion, "kernel model schema version");
  if (result.modelSchemaVersion !== intent.modelSchemaVersion) {
    throw new EditableArtifactKernelContractError(
      "Kernel result model schema does not match the canonical intent",
    );
  }
  try {
    assertBoundedKernelVersion(result.kernelVersion);
  } catch {
    throw new EditableArtifactKernelContractError(
      `Kernel version must contain 1-${EDITABLE_ARTIFACT_KERNEL_VERSION_MAX_BYTES} well-formed UTF-8 bytes`,
    );
  }
  const serverTransactionId = editableArtifactTransactionId(summary.transactionId);
  const priorStateHash = editableArtifactStateHash(summary.priorStateHash);
  if (priorStateHash !== artifact.stateHash) {
    throw new EditableArtifactKernelContractError(
      "Kernel committed transaction prior state does not match its authoritative basis",
    );
  }
  const stateHash = editableArtifactStateHash(summary.stateHash);
  const normalizedResolvedBase = editableArtifactCausalFrontier(
    summary.resolvedCausalBase.map((entry) => ({
      replicaId: editableArtifactReplicaId(entry.replicaId),
      counter: entry.counter,
    })),
  );
  if (!causalFrontiersEqual(normalizedResolvedBase, resolvedCausalBase)) {
    throw new EditableArtifactKernelContractError(
      "Kernel committed transaction resolved base does not match server authority",
    );
  }
  const resultingCausalFrontier = editableArtifactCausalFrontier(
    summary.resultingCausalFrontier.map((entry) => ({
      replicaId: editableArtifactReplicaId(entry.replicaId),
      counter: entry.counter,
    })),
  );
  const dotFrontier = editableArtifactCausalFrontier([
    {
      replicaId: editableArtifactReplicaId(summary.dot.replicaId),
      counter: summary.dot.counter,
    },
  ]);
  const dot = dotFrontier[0]!;
  if (dot.replicaId !== actor.replicaId) {
    throw new EditableArtifactKernelContractError(
      "Kernel transaction dot is not owned by the submitting replica",
    );
  }
  if (dot.counter !== intent.replicaCounter) {
    throw new EditableArtifactKernelContractError(
      "Kernel transaction dot does not match the authored replica counter",
    );
  }
  const seenOperationIds = new Set<string>();
  const operationIds = summary.operationIds.map((rawOperationId) => {
    const operationId = editableArtifactOperationId(rawOperationId);
    if (seenOperationIds.has(operationId)) {
      throw new EditableArtifactKernelContractError("Kernel returned duplicate operation ids");
    }
    seenOperationIds.add(operationId);
    return operationId;
  });
  const expectedFrontier = mergeCausalFrontiers(
    artifact.causalFrontier,
    editableArtifactCausalFrontier([
      { replicaId: actor.replicaId, counter: intent.replicaCounter },
    ]),
  );
  if (!causalFrontiersEqual(resultingCausalFrontier, expectedFrontier)) {
    throw new EditableArtifactKernelContractError(
      "Kernel resulting frontier does not exactly match committed operation dots",
    );
  }
  return Object.freeze({
    committedTransactionBytes: result.committedTransactionBytes.slice(),
    serverTransactionId,
    dot,
    operationIds: Object.freeze(operationIds),
    priorStateHash,
    resultingCausalFrontier,
    stateHash,
    kernelVersion: result.kernelVersion,
    modelSchemaVersion: result.modelSchemaVersion,
    operationProtocolVersion: summary.operationProtocolVersion,
  });
}
