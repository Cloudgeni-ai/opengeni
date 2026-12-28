import { sql } from "drizzle-orm";
import { withSubscriptionAccountAdministrators, type DbClient } from "../../src";

/** Longer than any busy machine needs for `select 1`, far shorter than a test's limit. */
const WAIT_MS = 10_000;

/**
 * Run `fn` as a request whose account:admin proof reads the caller's access on
 * `client`, which must have one connection. Asked while a transaction holds that
 * connection, the proof waits in vain. Returns how each question went; `fn` may
 * refuse its input, only the questions count.
 */
export async function administratorQuestions(
  client: DbClient,
  fn: () => Promise<unknown>,
): Promise<Array<"answered" | "asked inside a transaction">> {
  const questions: Array<"answered" | "asked inside a transaction"> = [];
  await withSubscriptionAccountAdministrators(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waited = new Promise<"asked inside a transaction">((resolve) => {
      timer = setTimeout(() => resolve("asked inside a transaction"), WAIT_MS);
    });
    const read = client.db.execute(sql`select 1`).then(() => "answered" as const);
    questions.push(await Promise.race([read, waited]));
    clearTimeout(timer);
    return null;
  }, fn).catch(() => undefined);
  return questions;
}
