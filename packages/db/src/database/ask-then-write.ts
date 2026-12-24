import type { SQL } from "drizzle-orm";

import type { RlsTransactionConfig } from "../plan-affinity";
import { sent } from "../sent-together";
import type { Database } from "./client";
import { rawRows, rowsOf } from "./raw-rows";
import {
  isTransactionHandle,
  type RlsContext,
  rlsContextScope,
  withOwnRlsScope,
} from "./rls-context";

type Row = Record<string, unknown>;

/** One statement's rows; throws that statement's own failure when it has none. */
export type Answer = <T extends Row = Row>() => T[];

/**
 * One transaction that waits on the database twice, however many statements it
 * takes: once for everything it asks, once for everything it writes.
 *
 *     await askThenWrite(db, context, {
 *       ask: { turn: sql`select ... for share`, lease: sql`select ... for key share` },
 *       write: ({ turn, lease }) => {
 *         if (!turn().length) throw turnLost();
 *         if (!lease().length) throw leaseLost();
 *         return [sql`insert into ...`, sql`update ...`];
 *       },
 *     });
 *
 * BEGIN, the scope and the questions leave together, in the order written; the
 * writes leave together with COMMIT. The backend runs them one after the other,
 * so locks are taken in that order and each statement sees what was committed
 * before it ran, exactly as if every answer had been awaited.
 *
 * Both rounds are lists of statements, so that none can wait for an answer of
 * its own round. What remains for the caller to get right:
 *
 * - Every question runs, whatever the ones before it answered. It may lock and
 *   read, and must write nothing that outlives the transaction. One that may
 *   run only after another said yes carries that condition itself.
 * - `write` reads the answers in the order they were asked, so the first refusal
 *   or failure is the one reported. Throwing refuses: nothing was written, and
 *   the transaction rolls back.
 *
 * It resolves once the transaction committed, with the rows of each write. A
 * write that failed rolls all of them back, and its own error is thrown.
 */
export async function askThenWrite<Name extends string>(
  db: Database,
  context: RlsContext,
  steps: {
    ask: Readonly<Record<Name, SQL | undefined>>;
    write: (answers: Readonly<Record<Name, Answer>>) => readonly SQL[];
  },
  transactionConfig?: RlsTransactionConfig,
): Promise<Row[][]> {
  const send = (tx: Database) =>
    (Object.entries(steps.ask) as [Name, SQL | undefined][]).map(
      ([name, statement]) =>
        [name, statement ? sent(rawRows(tx, statement)) : Promise.resolve([])] as const,
    );
  let asked: ReturnType<typeof send> | undefined;
  let writing: Promise<Row[]>[] = [];
  try {
    await withOwnRlsScope(
      db,
      rlsContextScope(context),
      async (tx) => {
        const questions = asked ?? send(tx);
        const outcomes = await Promise.allSettled(questions.map(([, answer]) => answer));
        const statements = steps.write(
          Object.fromEntries(
            questions.map(([name], index) => [name, answerOf(outcomes[index]!)]),
          ) as Record<Name, Answer>,
        );
        // Nothing is written after a failed question, also one nobody read.
        for (const outcome of outcomes) answerOf(outcome)();
        // Built before any is sent: one that cannot be must refuse the others.
        const built = statements.map((statement) => tx.execute(statement));
        writing = built.map((statement) => sent(sent(statement).then((rows) => rowsOf<Row>(rows))));
        // A savepoint has no COMMIT to send along, and its scope is restored next.
        if (isTransactionHandle(db)) await inOrder(writing);
      },
      {
        ...transactionConfig,
        sendFirst: (opening) => {
          // The pool repeats a transaction whose prepared statement became stale.
          writing = [];
          asked = send(opening);
        },
      },
    );
  } catch (error) {
    // A write that failed is the cause of whatever ended the transaction.
    await inOrder(writing);
    throw error;
  }
  return await inOrder(writing);
}

function answerOf(outcome: PromiseSettledResult<Row[]>): Answer {
  return <T extends Row>() => {
    if (outcome.status === "rejected") throw outcome.reason;
    return outcome.value as T[];
  };
}

/** The first failure in the order sent: the ones after it only say "aborted". */
async function inOrder(answers: readonly Promise<Row[]>[]): Promise<Row[][]> {
  const rows: Row[][] = [];
  for (const answer of answers) rows.push(await answer);
  return rows;
}
