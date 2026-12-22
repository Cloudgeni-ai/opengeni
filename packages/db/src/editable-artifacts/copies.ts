import { decodeCommittedTransactionSummary } from "@opengeni/contracts/editable-artifact-committed-transaction";
import { decodeEditableArtifactSerializedCommit } from "@opengeni/contracts/editable-artifact-serialized-commit";
import { cloneFrontier } from "./frontiers";
import { parseLiveEvent } from "./records";
import type {
  PersistedEditableArtifact,
  PersistedEditableArtifactCommittedTransactionRecord,
  PersistedEditableArtifactLiveOutboxRecord,
  PersistedEditableArtifactOperationRecord,
  PersistedEditableArtifactReceipt,
} from "./types";

export function cloneReceipt(
  receipt: PersistedEditableArtifactReceipt,
): PersistedEditableArtifactReceipt {
  return receipt.modality === "spreadsheet"
    ? Object.freeze({
        ...receipt,
        scope: Object.freeze({ ...receipt.scope }),
        intentBytes: receipt.intentBytes.slice(),
        modality: "spreadsheet" as const,
        causalBase: cloneFrontier(receipt.causalBase),
        resolvedCausalBase: cloneFrontier(receipt.resolvedCausalBase),
        resultingCausalFrontier: cloneFrontier(receipt.resultingCausalFrontier),
        selectiveUndoOperationIds: Object.freeze([...receipt.selectiveUndoOperationIds]),
      })
    : Object.freeze({
        ...receipt,
        scope: Object.freeze({ ...receipt.scope }),
        intentBytes: receipt.intentBytes.slice(),
        modality: receipt.modality,
      });
}

export function cloneOperation(
  operation: PersistedEditableArtifactOperationRecord,
): PersistedEditableArtifactOperationRecord {
  return Object.freeze({
    ...operation,
    scope: Object.freeze({ ...operation.scope }),
    dot: Object.freeze({ ...operation.dot }),
  });
}

export function cloneCommittedTransaction(
  transaction: PersistedEditableArtifactCommittedTransactionRecord,
): PersistedEditableArtifactCommittedTransactionRecord {
  if (!(transaction.committedTransactionBytes instanceof Uint8Array)) {
    throw new TypeError("Canonical committed transaction bytes must be a Uint8Array");
  }
  // Inspect the caller-owned buffer synchronously before copying, then inspect
  // the owned copy in validateOwnedCommitCandidate. This closes the only
  // mutable boundary before the first await without retaining caller memory.
  if (transaction.modality === "spreadsheet") {
    decodeCommittedTransactionSummary(transaction.committedTransactionBytes);
    return Object.freeze({
      ...transaction,
      scope: Object.freeze({ ...transaction.scope }),
      dot: Object.freeze({ ...transaction.dot }),
      resolvedCausalBase: cloneFrontier(transaction.resolvedCausalBase),
      resultingCausalFrontier: cloneFrontier(transaction.resultingCausalFrontier),
      operationIds: Object.freeze([...transaction.operationIds]),
      committedTransactionBytes: transaction.committedTransactionBytes.slice(),
    });
  }
  if (!(transaction.nativeReceiptBytes instanceof Uint8Array)) {
    throw new TypeError("Serialized native receipt bytes must be a Uint8Array");
  }
  decodeEditableArtifactSerializedCommit(
    transaction.committedTransactionBytes,
    transaction.modality,
  );
  return Object.freeze({
    ...transaction,
    scope: Object.freeze({ ...transaction.scope }),
    nativeReceiptBytes: transaction.nativeReceiptBytes.slice(),
    committedTransactionBytes: transaction.committedTransactionBytes.slice(),
  });
}

export function cloneOutbox(
  outbox: PersistedEditableArtifactLiveOutboxRecord,
): PersistedEditableArtifactLiveOutboxRecord {
  return Object.freeze({
    ...outbox,
    event: parseLiveEvent(outbox.event),
  });
}

export function cloneArtifact(
  artifact: Extract<PersistedEditableArtifact, { modality: "spreadsheet" }>,
): Extract<PersistedEditableArtifact, { modality: "spreadsheet" }>;

export function cloneArtifact(
  artifact: Extract<PersistedEditableArtifact, { modality: "document" | "presentation" }>,
): Extract<PersistedEditableArtifact, { modality: "document" | "presentation" }>;

export function cloneArtifact(artifact: PersistedEditableArtifact): PersistedEditableArtifact;

export function cloneArtifact(artifact: PersistedEditableArtifact): PersistedEditableArtifact {
  return artifact.modality === "spreadsheet"
    ? Object.freeze({
        ...artifact,
        scope: Object.freeze({ ...artifact.scope }),
        causalFrontier: cloneFrontier(artifact.causalFrontier),
      })
    : Object.freeze({
        ...artifact,
        scope: Object.freeze({ ...artifact.scope }),
        modality: artifact.modality,
      });
}
