import { AsyncLocalStorage } from "node:async_hooks";

import { isDatabasePersistenceFailure } from "../persistence-errors";
import type { Database } from "./client";

/**
 * One read-only transaction for the independent reads of one piece of work.
 *
 * Most reads of a turn start open a transaction for a single statement and
 * throw its scope away again: BEGIN, the scope, the read, COMMIT. Reads that run
 * under the same scope at about the same time can use one transaction instead.
 * Its statements go out without waiting for each other, and a read is done when
 * its own rows are back, not when a COMMIT is. A read that says what it asks
 * first sends that together with BEGIN, if it comes before BEGIN is sent.
 *
 * What a read can rely on stays the same:
 *
 * - READ COMMITTED takes a new snapshot for each statement, so a read sees
 *   everything committed before it was sent, as it did in its own transaction.
 * - Only reads with exactly the same scope share: account, workspace, subject,
 *   actor, site and locks. A plan family does not keep reads apart; it applies
 *   to a read that runs alone.
 * - The transaction is read only, so a read that turns out to write fails
 *   before it wrote anything.
 * - A database failure aborts the transaction for everyone in it, so each of its
 *   reads runs once more in an ordinary transaction of its own and gets its
 *   own result or error there. Reads can be repeated; that is why only they may
 *   share.
 */

/** A read joins a transaction only this long after it opened, which bounds how
 * long the transaction holds its shared locks. */
const JOIN_WINDOW_MS = 100;
/** Statements in flight run one after the other on the one backend, so only cheap
 * reads may share, and only this many at a time; the next one opens another
 * transaction, as it would have anyway. */
const MAX_READS_IN_FLIGHT = 4;

type SendFirst = (opening: Database) => void;

type SharedReadTransaction<Context> = {
  /** The scoped transaction, or null when it could not be opened. */
  opened: Promise<{ db: Database; context: Context } | null>;
  openedAt: number;
  inFlight: number;
  /** What its reads send together with BEGIN. */
  first: Set<SendFirst>;
  /** Set once it takes no more reads: it is about to commit, or it failed. */
  closed: boolean;
  /** Lets the transaction commit once no read is left. */
  finish: () => void;
};

type SharedReadRegistry = WeakMap<object, Map<string, SharedReadTransaction<never>[]>>;

const sharedReads = new AsyncLocalStorage<SharedReadRegistry>();

/** Reads marked `sharedRead` may share transactions while `run` runs. */
export function withSharedReads<T>(run: () => T): T {
  return sharedReads.getStore() ? run() : sharedReads.run(new WeakMap(), run);
}

export function readsAreShared(): boolean {
  return sharedReads.getStore() !== undefined;
}

/** A read asked its shared transaction for a savepoint. */
class NestedSharedReadError extends Error {
  constructor() {
    super("a shared read cannot open a nested transaction");
    this.name = "NestedSharedReadError";
  }
}

function withoutNesting(db: Database): Database {
  return new Proxy(db, {
    get(target, property) {
      if (property === "transaction") {
        return () => Promise.reject(new NestedSharedReadError());
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function mayShareAnotherRead(transaction: SharedReadTransaction<never>): boolean {
  return (
    !transaction.closed &&
    transaction.inFlight < MAX_READS_IN_FLIGHT &&
    performance.now() - transaction.openedAt < JOIN_WINDOW_MS
  );
}

/** The last read to finish lets the transaction commit, one turn of the event
 * loop later, so that a read which follows directly from it can still join. */
function release(transaction: SharedReadTransaction<never>): void {
  transaction.inFlight -= 1;
  if (transaction.inFlight > 0) return;
  setImmediate(() => {
    if (transaction.inFlight > 0) return;
    transaction.closed = true;
    transaction.finish();
  });
}

type OpenSharedRead<Context> = (
  body: (db: Database, context: Context) => Promise<void>,
  sendFirst: SendFirst,
) => Promise<void>;

/**
 * Run `read` in the shared transaction for `scopeKey`, opening one with `open`
 * when none takes another read, or alone with `alone` when sharing failed.
 */
export async function shareRead<T, Context>(input: {
  db: Database;
  /** Every value that decides what the transaction can see and which locks it holds. */
  scopeKey: string;
  /** Whether the opened transaction is the scope this read asked for. */
  fits: (context: Context) => boolean;
  read: (db: Database, context: Context) => Promise<T>;
  /** Sends what `read` asks first. Without a call, or after another transaction
   * than the one `read` gets, `read` asks it itself. */
  sendFirst?: SendFirst | undefined;
  /** Opens the read-only transaction and keeps it open until `body` settles. */
  open: OpenSharedRead<Context>;
  alone: () => Promise<T>;
}): Promise<T> {
  const registry = sharedReads.getStore();
  if (!registry) return await input.alone();
  let byScope = registry.get(input.db);
  if (!byScope) registry.set(input.db, (byScope = new Map()));
  const open = (byScope.get(input.scopeKey) ?? []).filter((candidate) => !candidate.closed);
  let transaction = open.find(mayShareAnotherRead) as SharedReadTransaction<Context> | undefined;
  const { sendFirst } = input;
  if (transaction) {
    if (sendFirst) transaction.first.add(sendFirst);
  } else {
    transaction = openSharedRead(input.open, sendFirst);
    open.push(transaction as SharedReadTransaction<never>);
  }
  byScope.set(input.scopeKey, open);

  transaction.inFlight += 1;
  try {
    const opened = await transaction.opened;
    if (opened && input.fits(opened.context)) return await input.read(opened.db, opened.context);
  } catch (error) {
    if (!(error instanceof NestedSharedReadError) && !isDatabasePersistenceFailure(error)) {
      throw error;
    }
    transaction.closed = true;
  } finally {
    // The pool may repeat the transaction, and this read is done with it.
    if (sendFirst) transaction.first.delete(sendFirst);
    release(transaction as SharedReadTransaction<never>);
  }
  return await input.alone();
}

function openSharedRead<Context>(
  open: OpenSharedRead<Context>,
  sendFirst: SendFirst | undefined,
): SharedReadTransaction<Context> {
  const opened = Promise.withResolvers<{ db: Database; context: Context } | null>();
  const finished = Promise.withResolvers<void>();
  const transaction: SharedReadTransaction<Context> = {
    opened: opened.promise,
    openedAt: performance.now(),
    inFlight: 0,
    first: new Set(sendFirst ? [sendFirst] : []),
    closed: false,
    finish: finished.resolve,
  };
  void open(
    async (db, context) => {
      opened.resolve({ db: withoutNesting(db), context });
      await finished.promise;
    },
    (opening) => {
      for (const send of transaction.first) send(opening);
    },
  ).then(
    () => undefined,
    () => {
      // Never opened: each read opens its own and reports what it meets there.
      // Lost later: its reads have failed or finished already, and a read-only
      // transaction has nothing to commit.
      transaction.closed = true;
      opened.resolve(null);
    },
  );
  return transaction;
}
