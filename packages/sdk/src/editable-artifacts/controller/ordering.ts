import type { EditableArtifactPendingTransaction } from "../types";

export function orderPendingTransactions(
  transactions: EditableArtifactPendingTransaction[],
): EditableArtifactPendingTransaction[] {
  const byId = new Map<string, EditableArtifactPendingTransaction>();
  const replicaCounters = new Set<string>();
  for (const transaction of transactions) {
    if (byId.has(transaction.clientTransactionId)) {
      throw new TypeError(`duplicate pending transaction ${transaction.clientTransactionId}`);
    }
    const counterKey = `${transaction.replicaId}\0${transaction.replicaCounter}`;
    if (replicaCounters.has(counterKey)) {
      throw new TypeError(
        `replica ${transaction.replicaId} reused counter ${transaction.replicaCounter}`,
      );
    }
    replicaCounters.add(counterKey);
    byId.set(transaction.clientTransactionId, transaction);
  }

  const children = new Map<string, string[]>();
  const indegree = new Map<string, number>();
  for (const transaction of transactions) {
    let count = 0;
    const dependency = transaction.previousLocalTransactionId;
    if (dependency && byId.has(dependency)) {
      const list = children.get(dependency) ?? [];
      list.push(transaction.clientTransactionId);
      children.set(dependency, list);
      count += 1;
    }
    indegree.set(transaction.clientTransactionId, count);
  }

  const ready = transactions
    .filter((transaction) => indegree.get(transaction.clientTransactionId) === 0)
    .sort(comparePendingStable);
  const ordered: EditableArtifactPendingTransaction[] = [];
  while (ready.length > 0) {
    const transaction = ready.shift();
    if (!transaction) break;
    ordered.push(transaction);
    for (const childId of children.get(transaction.clientTransactionId) ?? []) {
      const next = (indegree.get(childId) ?? 0) - 1;
      indegree.set(childId, next);
      if (next === 0) {
        const child = byId.get(childId);
        if (child) insertSorted(ready, child, comparePendingStable);
      }
    }
  }
  if (ordered.length !== transactions.length) {
    throw new TypeError("pending transaction dependencies contain a cycle");
  }
  return ordered;
}

function comparePendingStable(
  left: EditableArtifactPendingTransaction,
  right: EditableArtifactPendingTransaction,
): number {
  const replica = compareCodeUnits(left.replicaId, right.replicaId);
  if (replica !== 0) return replica;
  if (left.replicaCounter !== right.replicaCounter) {
    return left.replicaCounter < right.replicaCounter ? -1 : 1;
  }
  if (left.createdAt !== right.createdAt) return left.createdAt < right.createdAt ? -1 : 1;
  return compareCodeUnits(left.clientTransactionId, right.clientTransactionId);
}

export function compareCodeUnits(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function insertSorted<T>(values: T[], value: T, compare: (left: T, right: T) => number): void {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (compare(values[middle] as T, value) <= 0) low = middle + 1;
    else high = middle;
  }
  values.splice(low, 0, value);
}
