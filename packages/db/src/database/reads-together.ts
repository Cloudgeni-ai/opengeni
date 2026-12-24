import { nestedPostgresSqlState } from "../persistence-errors";
import type { Database } from "./client";

/** Sends a read as part of the group. Await the result as often as needed. */
export type StartRead = <T>(read: PromiseLike<T>) => Promise<T>;

/**
 * Several reads in flight at once on one transaction.
 *
 * The driver sends statements that are started together without waiting for
 * each answer, and PostgreSQL runs them one after another in the order they
 * were started. Reads that don't need each other's results then wait for the
 * database once instead of once each.
 *
 * Two things a plain `Promise.all` leaves open in a transaction:
 *
 * - After one statement fails, PostgreSQL refuses every later one with "current
 *   transaction is aborted" (25P02). Such a refusal can reach the caller before
 *   the failure that caused it. The caller gets the cause, whatever order the
 *   reads are listed or answered in.
 * - A read of several statements would go on after its transaction ended. This
 *   returns or throws only once every started read has finished.
 *
 * Reads only, and none that changes a setting of the transaction for a while:
 * the others would run under it. `readOutsideViewerVisibility` is the exception:
 * it sends its change, its one query and the restore in a single step.
 */
export function readsTogether<T>(
  callback: (db: Database, start: StartRead) => Promise<T>,
): (db: Database) => Promise<T> {
  return async (db) => {
    const started: Promise<unknown>[] = [];
    let failure: { error: unknown; causedByAnother: boolean } | undefined;
    /** The first failure counts, unless it was only the result of another. */
    const failed = (error: unknown) => {
      const causedByAnother = nestedPostgresSqlState(error) === "25P02";
      if (!failure || (failure.causedByAnother && !causedByAnother))
        failure = { error, causedByAnother };
    };
    const start: StartRead = (read) => {
      // A query builder runs again each time it is awaited; a promise doesn't.
      const running = Promise.resolve(read);
      started.push(running.catch(failed));
      return running;
    };
    let result: T | undefined;
    try {
      result = await callback(db, start);
    } catch (error) {
      failed(error);
    }
    await Promise.all(started);
    if (failure) throw (failure as { error: unknown }).error;
    return result as T;
  };
}
