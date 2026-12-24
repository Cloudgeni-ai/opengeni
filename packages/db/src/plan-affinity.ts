import type { PgTransactionConfig } from "drizzle-orm/pg-core";
import type { Database } from "./database/client";

/**
 * Transactions that run the same large statements.
 *
 * A prepared plan belongs to one connection, and planning is dear here: every
 * policy on every table a statement reads is expanded into its plan, so the
 * session list spends as long planning as executing. PostgreSQL also plans a
 * statement for its first five runs on a connection before it considers
 * keeping a plan, and a pooled connection closes when it has been idle for a
 * moment, so a connection rarely ran one list statement often enough.
 *
 * A transaction that names its family gets both halves of the remedy:
 *
 * - it goes to an idle connection that served the family before, when there is
 *   one (never waiting for it, never opening one for it), and
 * - its statements keep one plan for all parameter values
 *   (`plan_cache_mode = force_generic_plan`), from the first run on.
 *
 * Name a family only for statements whose plan does not depend on the bound
 * values. One that reads a search text, or a date window whose size decides
 * between two indexes, needs its values to plan and must stay out.
 */
export type PlanFamily =
  | "session-list"
  | "agent-step"
  /** Reads of a chat, its access or its running turn, every row found by id. */
  | "session-read"
  /** The integrations installed in a workspace: a dozen tables, dear to plan. */
  | "integration-list";

export type RlsTransactionConfig = PgTransactionConfig & {
  planFamily?: PlanFamily;
  /**
   * The callback only reads, a few rows by their keys, and nothing it does
   * depends on having the transaction to itself: no settings, no locks, no
   * savepoints. A read others would have to wait for stays out. It starts
   * together with BEGIN, returns without waiting for a COMMIT, and may run
   * again when its transaction failed. Inside `withSharedReads` it may also
   * share one with other such reads of the same scope (see
   * database/shared-reads.ts).
   */
  sharedRead?: boolean;
  /**
   * Sends the transaction's first statements right behind its scope, together
   * with BEGIN, so that they are not waited for separately. `opening` is for
   * statements sent before `sendFirst` returns (see sent-together.ts), and they
   * must leave nothing behind outside a transaction: locks and reads. A
   * savepoint never calls it, nor does a pool that cannot send with BEGIN. A
   * `sharedRead` needs none: it starts with BEGIN anyway.
   */
  sendFirst?: ((opening: Database) => void) | undefined;
};
