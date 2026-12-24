import { AsyncLocalStorage } from "node:async_hooks";
import type postgres from "postgres";

import { isDatabasePersistenceFailure } from "../persistence-errors";
import { sent } from "../sent-together";
import type { Database } from "./client";
import { EarlyReadHandle, driverOf } from "./early-read";

/**
 * One read-only transaction for the independent reads of one piece of work.
 *
 * Most reads of a turn start open a transaction for a single statement and
 * throw its scope away again: BEGIN, the scope, the read, COMMIT. Reads that run
 * under the same scope at about the same time can use one transaction instead.
 * Its statements go out without waiting for each other, and a read is done when
 * its own rows are back, not when a COMMIT is. A read that comes before BEGIN is
 * sent starts right behind it (see early-read.ts), so its first statement is not
 * waited for separately.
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
 *   own result or error there, also when it caught the failure and answered
 *   without what it could not get. Reads can be repeated; that is why only they
 *   may share, and why one may start before its transaction is certain.
 *
 * A shared read must leave the transaction as it is. A statement that changes a
 * setting or takes an advisory lock would do so for the other reads as well, and
 * a savepoint would take their statements in, so none of them is sent: the read
 * runs again in a transaction of its own, also when it catches the refusal.
 *
 * A read may use other readers, which ask for the scope they need. When that is
 * the one it already runs in, they read on in the same transaction: there is
 * nothing to set, and a savepoint would only protect it from a failure that
 * repeats the whole read anyway. Any other scope sends the read to a transaction
 * of its own.
 */

/** A read joins a transaction only this long after it opened, which bounds how
 * long the transaction holds its shared locks. */
const JOIN_WINDOW_MS = 100;
/** Statements in flight run one after the other on the one backend, so only cheap
 * reads may share, and only this many at a time; the next one opens another
 * transaction, as it would have anyway. */
const MAX_READS_IN_FLIGHT = 4;

/** Starts a read whose first statements leave together with BEGIN. */
type StartEarly = (opening: Database) => void;

type SharedReadTransaction<Context> = {
  /** The scoped transaction, or null when it could not be opened. */
  opened: Promise<{ db: Database; context: Context } | null>;
  openedAt: number;
  inFlight: number;
  /** The reads that start with BEGIN, until each is done. */
  early: Set<StartEarly>;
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

/** Whether a shared read may use one transaction with other reads here. */
export function insideSharedReads(): boolean {
  return sharedReads.getStore() !== undefined;
}

/** Statements that change the transaction for every read in it. */
const CHANGES_TRANSACTION =
  /\bset_config\s*\(|\bpg_(?:try_)?advisory_|^\s*(?:set|reset|lock|savepoint)\b/i;

/** A read asked for something it only gets in a transaction of its own. */
export class NotSharableReadError extends Error {
  override readonly name = "NotSharableReadError";
}

/** The scope a shared read runs in, for the readers it uses itself. */
type EnteredScope = {
  scope: unknown;
  /** Known once the transaction is open. */
  context: Promise<unknown>;
};

const enteredScopes = new WeakMap<object, EnteredScope>();

/** The scope of a shared read's own handle, as `shareRead` got it. */
export function enteredSharedRead<Scope, Context>(
  db: Database,
): { scope: Scope; context: Promise<Context> } | undefined {
  return enteredScopes.get(db) as { scope: Scope; context: Promise<Context> } | undefined;
}

/** Notes that a read needs a transaction of its own, and says why. */
type Refuse = (reason: string) => NotSharableReadError;

/** Whether one of a read's own statements failed. One that got every answer is
 * whole, whatever happened to the transaction afterwards. */
type Attempt = { failed: boolean };

/** What Drizzle uses of a statement, which is sent when it is awaited. */
type Statement = PromiseLike<unknown> & { values(): PromiseLike<unknown> };

function noting(attempt: Attempt, answer: PromiseLike<unknown>): PromiseLike<unknown> {
  return {
    then: (resolve, reject) =>
      answer
        .then(undefined, (error: unknown) => {
          attempt.failed = true;
          throw error;
        })
        .then(resolve, reject),
  };
}

/** The driver as a shared read may use it. */
function sharedDriver(driver: postgres.Sql, attempt: Attempt, refuse: Refuse): postgres.Sql {
  const unsafe = (...statement: Parameters<postgres.Sql["unsafe"]>) => {
    if (CHANGES_TRANSACTION.test(statement[0])) {
      throw refuse("a shared read cannot change its transaction");
    }
    const query = driver.unsafe(...statement) as unknown as Statement;
    return Object.assign(noting(attempt, query), {
      values: () => noting(attempt, query.values()),
    });
  };
  return { unsafe } as unknown as postgres.Sql;
}

function sharedReadHandle(db: Database, entered: EnteredScope, refuse: Refuse): Database {
  const handle = new Proxy(db, {
    get(target, property) {
      if (property === "transaction") {
        return () => Promise.reject(refuse("a shared read cannot open a savepoint"));
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  enteredScopes.set(handle, entered);
  return handle;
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
  startEarly: StartEarly,
) => Promise<void>;

/**
 * Run `read` in the shared transaction for `scopeKey`, opening one with `open`
 * when none takes another read, or alone with `alone` when sharing failed.
 */
export async function shareRead<T, Context>(input: {
  db: Database;
  /** Every value that decides what the transaction can see and which locks it holds. */
  scopeKey: string;
  /** The same, for `enteredSharedRead`. */
  scope: unknown;
  /** Whether the opened transaction is the scope this read asked for. */
  fits: (context: Context) => boolean;
  read: (db: Database, context: Context) => Promise<T>;
  /** What is known of the context before the transaction is open. */
  earlyContext: Context;
  /** A transaction handle that sends through `driver`. */
  handleFor: (driver: postgres.Sql) => Database;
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

  // Not left to the error alone: the read may catch it and answer without what
  // it could not get.
  let refused = false;
  const refuse: Refuse = (reason) => {
    refused = true;
    return new NotSharableReadError(reason);
  };
  const { scope } = input;
  const handleFor = (attempt: Attempt) => (driver: postgres.Sql) =>
    input.handleFor(sharedDriver(driver, attempt, refuse));

  // Started again when the pool repeats a BEGIN that did not succeed.
  let early: { handle: EarlyReadHandle<Context>; answer: Promise<T>; attempt: Attempt } | undefined;
  // The transaction may have been opened by another read, so this one keeps its
  // own actor, signal and timing.
  const startEarly = AsyncLocalStorage.bind((opening: Database) => {
    early?.handle.abandon();
    const attempt = { failed: false };
    const handle = new EarlyReadHandle<Context>(opening, handleFor(attempt));
    const db = sharedReadHandle(handle.db, { scope, context: handle.context }, refuse);
    early = {
      handle,
      answer: sent((async () => await input.read(db, input.earlyContext))()),
      attempt,
    };
  });
  if (transaction) {
    transaction.early.add(startEarly);
  } else {
    transaction = openSharedRead(input.open, startEarly);
    open.push(transaction as SharedReadTransaction<never>);
  }
  byScope.set(input.scopeKey, open);

  transaction.inFlight += 1;
  let attempt: Attempt = { failed: false };
  try {
    const opened = await transaction.opened;
    if (opened && input.fits(opened.context)) {
      const { db, context } = opened;
      early?.handle.continueIn(db, context);
      attempt = early?.attempt ?? attempt;
      const answer = await (early?.answer ??
        input.read(
          sharedReadHandle(
            handleFor(attempt)(driverOf(db)),
            { scope, context: Promise.resolve(context) },
            refuse,
          ),
          context,
        ));
      if (!refused && !attempt.failed) return answer;
    } else {
      early?.handle.abandon();
    }
  } catch (error) {
    if (isDatabasePersistenceFailure(error)) attempt.failed = true;
    if (!refused && !attempt.failed && !(error instanceof NotSharableReadError)) throw error;
  } finally {
    // A database failure ended the transaction for everyone.
    if (attempt.failed) transaction.closed = true;
    // The pool may repeat the transaction, and this read is done with it.
    transaction.early.delete(startEarly);
    release(transaction as SharedReadTransaction<never>);
  }
  return await input.alone();
}

function openSharedRead<Context>(
  open: OpenSharedRead<Context>,
  startEarly: StartEarly,
): SharedReadTransaction<Context> {
  const opened = Promise.withResolvers<{ db: Database; context: Context } | null>();
  const finished = Promise.withResolvers<void>();
  const transaction: SharedReadTransaction<Context> = {
    opened: opened.promise,
    openedAt: performance.now(),
    inFlight: 0,
    early: new Set([startEarly]),
    closed: false,
    finish: finished.resolve,
  };
  void open(
    async (db, context) => {
      opened.resolve({ db, context });
      await finished.promise;
    },
    (opening) => {
      for (const start of transaction.early) start(opening);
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
