import { AsyncLocalStorage } from "node:async_hooks";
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
export type PlanFamily = "session-list";

export type RlsTransactionConfig = PgTransactionConfig & { planFamily?: PlanFamily };

const beginningFamily = new AsyncLocalStorage<PlanFamily | undefined>();

/**
 * Run `begin`, which opens a pool transaction before it first yields, for a
 * family. The transaction's own work must run under `outsidePlanFamily`, or a
 * separate transaction it opens would be taken for the family's.
 */
export function beginningInPlanFamily<T>(family: PlanFamily | undefined, begin: () => T): T {
  return family ? beginningFamily.run(family, begin) : begin();
}

export function outsidePlanFamily<T>(run: () => T): T {
  return beginningFamily.getStore() ? beginningFamily.run(undefined, run) : run();
}

/** The family of the transaction being opened, if it named one. */
export function planFamilyBeingOpened(): PlanFamily | undefined {
  return beginningFamily.getStore();
}
