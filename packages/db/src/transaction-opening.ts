import { AsyncLocalStorage } from "node:async_hooks";
import type { PgTransactionConfig } from "drizzle-orm/pg-core";
import type postgres from "postgres";

import type { PlanFamily } from "./plan-affinity";

/**
 * How a pool transaction opens. Drizzle hands the driver only the callback, so
 * the rest travels beside it, from the code that opens the transaction to the
 * pool's `begin`.
 */
export type TransactionOpening = {
  /** Transaction modes for the BEGIN itself, instead of a SET TRANSACTION after it. */
  modes: string;
  planFamily?: PlanFamily | undefined;
  /**
   * Sends queries together with BEGIN, which saves waiting for BEGIN alone.
   * The transaction's callback still starts only after BEGIN succeeded. If BEGIN
   * fails, these queries run outside a transaction, so they must leave nothing
   * behind there: settings local to the transaction, transaction locks and reads.
   */
  first?: ((sql: postgres.Sql) => void) | undefined;
};

const beingOpened = new AsyncLocalStorage<TransactionOpening | undefined>();

/**
 * Run `begin`, which opens a pool transaction before it first yields. The
 * transaction's own work must run under `insideTransaction`, or a separate
 * transaction it opens would open the same way.
 */
export function openingTransaction<T>(opening: TransactionOpening, begin: () => T): T {
  return beingOpened.run(opening, begin);
}

export function insideTransaction<T>(run: () => T): T {
  return beingOpened.getStore() ? beingOpened.run(undefined, run) : run();
}

export function transactionBeingOpened(): TransactionOpening | undefined {
  return beingOpened.getStore();
}

export function transactionModes(config: PgTransactionConfig): string {
  return [
    config.isolationLevel && `isolation level ${config.isolationLevel}`,
    config.accessMode,
    config.deferrable === undefined
      ? undefined
      : config.deferrable
        ? "deferrable"
        : "not deferrable",
  ]
    .filter(Boolean)
    .join(" ");
}
