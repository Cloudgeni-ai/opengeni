import { sent } from "../sent-together";
import type { PlanFamily } from "../plan-affinity";
import type { Database } from "./client";
import { type RlsContext, withRlsContext, withWorkspaceRls } from "./rls-context";

/**
 * `readInRlsContext`, or `readInWorkspace` without an account, for a read that
 * knows its first question beforehand. The question leaves together with BEGIN
 * and the scope, so a read that needs no second one waits for the database once.
 *
 * `first` returns the query itself and doesn't wait for it: what it sends must
 * have left when it returns (see sent-together.ts). `then` gets the rows, and
 * may ask more.
 */
export async function readStartingWith<First, T>(
  db: Database,
  context: RlsContext | { accountId: null; workspaceId: string },
  first: (db: Database) => PromiseLike<First>,
  then: (db: Database, first: First) => T | Promise<T>,
  /** For the read alone in its transaction (see plan-affinity.ts). */
  planFamily?: PlanFamily,
): Promise<T> {
  let asked: Promise<First> | undefined;
  const read = async (scoped: Database) => await then(scoped, await (asked ?? sent(first(scoped))));
  const config = {
    sharedRead: true,
    ...(planFamily ? { planFamily } : {}),
    sendFirst: (opening: Database) => {
      asked = sent(first(opening));
    },
  };
  return context.accountId === null
    ? await withWorkspaceRls(db, context.workspaceId, read, config)
    : await withRlsContext(db, context, read, config);
}
