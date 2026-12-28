import type { PgTransactionConfig } from "drizzle-orm/pg-core";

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
  /** What chats hear of their agent tasks: few rows by id, under dear policies. */
  | "agent-tasks"
  /** The integrations installed in a workspace: a dozen tables, dear to plan. */
  | "integration-list";

export type RlsTransactionConfig = PgTransactionConfig & {
  planFamily?: PlanFamily;
  /**
   * The callback only reads, a few rows by their keys, and nothing it does
   * depends on having the transaction to itself: no settings, no locks, no
   * savepoints. A read others would have to wait for stays out. Inside
   * `withSharedReads` it may then share one with other such reads of the same
   * scope (see database/shared-reads.ts).
   */
  sharedRead?: boolean;
};
