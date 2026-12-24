import type { PgWireProxy } from "@opengeni/testing/pg-wire-proxy";
import { expect } from "bun:test";

/**
 * Runs what `prepare` returns, one transaction, once for each statement between
 * its BEGIN and COMMIT, and has the server refuse that statement because its
 * result type changed since it was prepared. The pool has to repeat the
 * transaction as a whole, so nobody notices: what each run returns and stores
 * is for the caller to check. The proxy traces, and its client has one
 * connection. Returns how often it ran.
 */
export async function refuseEachStatementOnce(
  proxy: PgWireProxy,
  prepare: () => Promise<() => Promise<unknown>>,
): Promise<number> {
  const run = async (refused?: number) => {
    const transaction = await prepare();
    proxy.reset();
    if (refused !== undefined) proxy.refuseStatement(refused);
    await transaction();
    const statements = proxy.statements().map((text) => text.trim().toLowerCase());
    expect(statements.at(-1)).toStartWith("commit");
    expect(statements.filter((text) => text.startsWith("begin"))).toHaveLength(
      refused === undefined ? 1 : 2,
    );
    return statements.length;
  };
  const commit = (await run()) - 1;
  expect(commit).toBeGreaterThan(3);
  for (let position = 1; position < commit; position += 1) await run(position);
  return commit;
}
