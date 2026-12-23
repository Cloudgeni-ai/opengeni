import { sent } from "../sent-together";
import { insideTransaction, openingTransaction } from "../transaction-opening";
import type { Database } from "./client";
import { openingTransactionHandle, takesTransactionOpening } from "./rls-context";

/**
 * A transaction whose first statements leave together with BEGIN, for work that
 * no tenant scope covers yet, such as finding out which tenants a person has.
 * With a tenant, use `withRlsScope` and its `sendFirst`.
 *
 * `first` sends its statements before it returns (see sent-together.ts). They
 * must leave nothing behind outside a transaction: settings local to it, locks
 * and reads. `then` starts once they have answered. Inside another transaction,
 * and on a pool that cannot send with BEGIN, `first` runs right after the
 * transaction opened.
 */
export async function transactionStartingWith<First, T>(
  db: Database,
  first: (db: Database) => Promise<First>,
  then: (db: Database, first: First) => Promise<T>,
): Promise<T> {
  let answer: Promise<First> | undefined;
  const transaction = async (tx: unknown) =>
    await insideTransaction(
      async () => await then(tx as Database, await (answer ?? first(tx as Database))),
    );
  if (!takesTransactionOpening(db)) return await db.transaction(transaction);
  return await openingTransaction(
    {
      modes: "",
      first: (driver) => {
        // Reported by the transaction, or not at all when BEGIN itself failed.
        answer = sent(first(openingTransactionHandle(db, driver)));
      },
    },
    () => db.transaction(transaction),
  );
}
