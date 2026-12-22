import postgres from "postgres";

/**
 * Hold row locks from a separate connection, so a test can stop another
 * statement at an exact point and make a second change while it waits.
 * `lock` runs in the holding transaction and its rows are returned.
 */
export async function holdRowLocks<T>(
  url: string,
  lock: (tx: postgres.TransactionSql) => Promise<T>,
): Promise<{ rows: T; release: () => Promise<void> }> {
  const client = postgres(url, { max: 1 });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  let locked!: (rows: T) => void;
  const held = new Promise<T>((resolve) => {
    locked = resolve;
  });
  const done = client.begin(async (tx) => {
    locked(await lock(tx));
    await released;
  });
  const rows = await Promise.race([
    held,
    done.then(() => {
      throw new Error("The locking transaction ended before it held its locks.");
    }),
  ]);
  return {
    rows,
    release: async () => {
      release();
      await done;
      await client.end();
    },
  };
}

/**
 * Wait until at least `count` sessions of this database wait on a lock, or
 * until `settled()` (what was expected to wait finished instead).
 */
export async function waitForBlockedSessions(
  sql: postgres.Sql,
  count: number,
  settled: () => boolean = () => false,
  timeoutMs = 15_000,
): Promise<number> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const [row] = await sql<{ blocked: number }[]>`
      select count(*)::int as blocked from pg_stat_activity
      where datname = current_database() and cardinality(pg_blocking_pids(pid)) > 0`;
    const blocked = row?.blocked ?? 0;
    if (blocked >= count || settled()) return blocked;
    if (Date.now() > deadline)
      throw new Error(`Waited for ${count} blocked sessions; saw ${blocked}.`);
    await Bun.sleep(20);
  }
}
