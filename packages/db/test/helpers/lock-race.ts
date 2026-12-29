import type postgres from "postgres";
import { nestedPostgresSqlState } from "../../src";

export type Settled =
  | { ok: true; value: unknown }
  | { ok: false; state: string | null; message: string };

async function settle(promise: Promise<unknown>): Promise<Settled> {
  return await promise.then(
    (value): Settled => ({ ok: true, value }),
    (error: unknown): Settled => ({
      ok: false,
      state: nestedPostgresSqlState(error) ?? null,
      message: String(error),
    }),
  );
}

export async function waitForBlockedBackends(admin: postgres.Sql, expected: number): Promise<void> {
  for (let poll = 0; poll < 400; poll += 1) {
    const [row] = await admin<{ blocked: number }[]>`
      select count(*)::int as blocked from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock'`;
    if (row!.blocked >= expected) return;
    await Bun.sleep(25);
  }
  throw new Error(`fewer than ${expected} backends are waiting for a lock`);
}

/**
 * PostgreSQL's own count for this database. Some commands replay a 40P01
 * abort, so their callers never see one. The aborted backend reports it when
 * it goes idle, before its client hears that the rollback is done.
 */
export async function deadlockCount(admin: postgres.Sql): Promise<number> {
  const [row] = await admin<{ deadlocks: number }[]>`
    select deadlocks::int as deadlocks from pg_stat_database
    where datname = current_database()`;
  return row!.deadlocks;
}

/**
 * Hold a row lock until `first` and then `second` wait, and release it. What
 * both sides do from there is up to the order in which they take their locks.
 */
export async function raceBehindRowLock(
  admin: postgres.Sql,
  input: {
    hold: (holder: postgres.TransactionSql) => Promise<{ length: number }>;
    first: () => Promise<unknown>;
    second: () => Promise<unknown>;
  },
): Promise<[Settled, Settled]> {
  const sides = await admin.begin(async (holder) => {
    if ((await input.hold(holder)).length !== 1) throw new Error("the race holds no row");
    const first = settle(input.first());
    await waitForBlockedBackends(admin, 1);
    const second = settle(input.second());
    await waitForBlockedBackends(admin, 2);
    // Wrapped: returning the promises themselves would wait for them here.
    return { first, second };
  });
  return await Promise.all([sides.first, sides.second]);
}
