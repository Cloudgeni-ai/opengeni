/**
 * Mark a statement of a transaction as sent before the ones ahead of it have
 * answered. One connection runs its statements in the order they were sent, so
 * locks and visibility stay as if each had been awaited; only the waiting for
 * each answer in turn is saved.
 *
 *     const turn = sent(lockTurn(tx));
 *     const lease = sent(readLease(tx));
 *     if (!(await turn)) throw turnLost();
 *     if (!(await lease)) throw leaseLost();
 *
 * Await the answers in the order the statements were sent: once one fails, the
 * later ones fail with "current transaction is aborted", so the first failure
 * met is the cause. The caller may throw without awaiting the rest: they are on
 * their way already, and the rollback follows them. Send a statement early only
 * if it is harmless when an earlier check refuses, because it still runs then.
 *
 * Two things to know when `statement` is an async function. It sends in the
 * order it was called only if it uses `sent` or `rawRows` itself; a plain
 * `await` of a query sends it a moment later. And if it sends again after an
 * answer, await it before leaving the transaction, or that statement would
 * follow the rollback.
 */
export function sent<T>(statement: PromiseLike<T>): Promise<T> {
  // A query builder sends when `then` is called. Call it now: awaiting it would
  // only do so a moment later, after statements written below this one.
  const answer = new Promise<T>((resolve, reject) => statement.then(resolve, reject));
  answer.catch(() => undefined);
  return answer;
}

/**
 * Where a step of a transaction leaves the answers it does not wait for, so
 * that the step after it can send its own statements at once. The transaction
 * reads them in the order they were left here, before it reports success.
 */
export type LaterAnswers = {
  /** What it finds may have to stop the transaction: read before COMMIT. */
  checked(answer: Promise<unknown>): void;
  /**
   * Only a failure of the statement itself matters. COMMIT then rolls back and
   * the transaction throws that failure, so nothing has to wait for the answer.
   */
  unchecked(answer: Promise<unknown>): void;
};
