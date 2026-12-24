import type postgres from "postgres";

import type { Database } from "./client";

/**
 * How many microtasks after BEGIN was sent a statement may still follow it. A
 * query that is awaited is sent a few microtasks after the read asked for it.
 * No answer can arrive in between, because the event loop does not turn, so the
 * connection is certainly still this transaction's.
 */
const MICROTASKS_AFTER_BEGIN = 24;

type StatementResult = ReturnType<postgres.Sql["unsafe"]>;
type StatementArguments = [text: string, parameters?: never];

/** What Drizzle uses of a query that has not been sent yet. */
function onceOpened(opened: Promise<postgres.Sql>, statement: StatementArguments): StatementResult {
  const answer = (rows: (sent: StatementResult) => PromiseLike<unknown>) => {
    // Lazy like the driver's own queries: awaiting it sends it.
    const later: PromiseLike<unknown> = {
      then: (resolve, reject) =>
        opened.then((sql) => rows(sql.unsafe(...statement))).then(resolve, reject),
    };
    return later;
  };
  return Object.assign(
    answer((sent) => sent),
    {
      values: () => answer((sent) => sent.values()),
    },
  ) as unknown as StatementResult;
}

/** What a transaction handle sends its statements through. */
export function driverOf(db: Database): postgres.Sql {
  return (db as unknown as { session: { client: postgres.Sql } }).session.client;
}

/**
 * The handle of a read that starts before its transaction is open. What the
 * read asks at once leaves together with BEGIN and the scope; what it asks
 * later goes through the open transaction, and waits for that if it must.
 *
 * If BEGIN fails, the first statements run outside a transaction and without a
 * scope, so nothing the read makes of them may be used.
 */
export class EarlyReadHandle<Context> {
  readonly db: Database;
  /** The scope the transaction was opened with. */
  readonly context: Promise<Context>;
  readonly #opened = Promise.withResolvers<{ driver: postgres.Sql; context: Context }>();
  /** Where a statement goes now, or undefined while it has to wait. */
  #driver: postgres.Sql | undefined;

  /** `opening` is good for statements that leave together with BEGIN. */
  constructor(opening: Database, handleFor: (driver: postgres.Sql) => Database) {
    this.context = this.#opened.promise.then(({ context }) => context);
    this.context.catch(() => undefined);
    const continued = this.#opened.promise.then((transaction) => transaction.driver);
    continued.catch(() => undefined);
    const driver = driverOf(opening);
    this.#driver = driver;
    void this.#closeOpening(driver);
    const unsafe = (...statement: StatementArguments) =>
      this.#driver?.unsafe(...statement) ?? onceOpened(continued, statement);
    this.db = handleFor({ unsafe } as unknown as postgres.Sql);
  }

  async #closeOpening(opening: postgres.Sql): Promise<void> {
    for (let turn = 0; turn < MICROTASKS_AFTER_BEGIN; turn += 1) await undefined;
    if (this.#driver === opening) this.#driver = undefined;
  }

  /** The transaction is open; the read goes on in it. */
  continueIn(transaction: Database, context: Context): void {
    const driver = driverOf(transaction);
    this.#driver = driver;
    this.#opened.resolve({ driver, context });
  }

  /** The read's transaction is not used: whatever it still asks fails. */
  abandon(): void {
    this.#driver = undefined;
    this.#opened.reject(new Error("This read's transaction did not open"));
  }
}
