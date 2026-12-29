import type {
  EditableArtifactCausalFrontier,
  EditableArtifactCommittedTransaction,
  EditableArtifactPendingTransaction,
  EditableArtifactSerializedCommittedTransaction,
  EditableArtifactSerializedSnapshot,
  EditableArtifactSpreadsheetCommittedTransaction,
  EditableArtifactSpreadsheetPendingTransaction,
  EditableArtifactSpreadsheetSnapshot,
  EditableArtifactStoredReplica,
} from "../types";
import { MAX_IDENTIFIER_BYTES } from "./limits";
import { compareCodeUnits } from "./ordering";
import { boundedNonEmpty } from "./values";

export function cloneSnapshot(
  snapshot: EditableArtifactSpreadsheetSnapshot,
): EditableArtifactSpreadsheetSnapshot;

export function cloneSnapshot(
  snapshot: EditableArtifactSerializedSnapshot,
): EditableArtifactSerializedSnapshot;

export function cloneSnapshot(
  snapshot: EditableArtifactStoredReplica["snapshot"],
): EditableArtifactStoredReplica["snapshot"];

export function cloneSnapshot(
  snapshot: EditableArtifactStoredReplica["snapshot"],
): EditableArtifactStoredReplica["snapshot"] {
  return snapshot.modality === "spreadsheet"
    ? {
        ...snapshot,
        causalFrontier: cloneFrontier(snapshot.causalFrontier),
        bytes: snapshot.bytes.slice(),
      }
    : { ...snapshot, bytes: snapshot.bytes.slice() };
}

export function cloneCommitted(
  transaction: EditableArtifactSpreadsheetCommittedTransaction,
): EditableArtifactSpreadsheetCommittedTransaction;

export function cloneCommitted(
  transaction: EditableArtifactSerializedCommittedTransaction,
): EditableArtifactSerializedCommittedTransaction;

export function cloneCommitted(
  transaction: EditableArtifactCommittedTransaction,
): EditableArtifactCommittedTransaction;

export function cloneCommitted(
  transaction: EditableArtifactCommittedTransaction,
): EditableArtifactCommittedTransaction {
  return transaction.modality === "spreadsheet"
    ? {
        ...transaction,
        causalFrontier: cloneFrontier(transaction.causalFrontier),
        committedTransactionBytes: transaction.committedTransactionBytes.slice(),
      }
    : {
        ...transaction,
        committedTransactionBytes: transaction.committedTransactionBytes.slice(),
      };
}

export function clonePending(
  transaction: EditableArtifactSpreadsheetPendingTransaction,
): EditableArtifactSpreadsheetPendingTransaction;

export function clonePending(
  transaction: Exclude<EditableArtifactPendingTransaction, { modality: "spreadsheet" }>,
): Exclude<EditableArtifactPendingTransaction, { modality: "spreadsheet" }>;

export function clonePending(
  transaction: EditableArtifactPendingTransaction,
): EditableArtifactPendingTransaction;

export function clonePending(
  transaction: EditableArtifactPendingTransaction,
): EditableArtifactPendingTransaction {
  return transaction.modality === "spreadsheet"
    ? {
        ...transaction,
        causalBase: cloneFrontier(transaction.causalBase),
        selectiveUndoTargets: [...transaction.selectiveUndoTargets],
        commandBytes: transaction.commandBytes.slice(),
        intentBytes: transaction.intentBytes.slice(),
      }
    : {
        ...transaction,
        commandBytes: transaction.commandBytes.slice(),
        intentBytes: transaction.intentBytes.slice(),
      };
}

export function cloneFrontier(
  frontier: EditableArtifactCausalFrontier,
): EditableArtifactCausalFrontier {
  return frontier.map((entry) => ({ ...entry }));
}

export function frontiersEqual(
  left: readonly Readonly<{ replicaId: string; counter: number }>[],
  right: readonly Readonly<{ replicaId: string; counter: number }>[],
): boolean {
  return (
    left.length === right.length &&
    left.every(
      (entry, index) =>
        entry.replicaId === right[index]?.replicaId && entry.counter === right[index]?.counter,
    )
  );
}

export function normalizeIdentifiers(values: readonly string[], label: string): readonly string[] {
  if (!Array.isArray(values)) throw new TypeError(`${label} must be an array`);
  if (values.length > 1_024) throw new RangeError(`${label} exceeds 1024 entries`);
  const normalized = values.map((value, index) =>
    boundedNonEmpty(value, `${label}[${index}]`, MAX_IDENTIFIER_BYTES),
  );
  normalized.sort(compareCodeUnits);
  for (let index = 1; index < normalized.length; index += 1) {
    if (normalized[index - 1] === normalized[index]) {
      throw new TypeError(`${label} contains a duplicate identifier`);
    }
  }
  return normalized;
}

export function identifiersEqual(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}
