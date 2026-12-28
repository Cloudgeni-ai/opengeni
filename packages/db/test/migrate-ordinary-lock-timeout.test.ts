import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireBlankTestDatabase, type BlankTestDatabase } from "@opengeni/testing/shared-pg";
import { readFileSync } from "node:fs";
import postgres from "postgres";
import { executeMigrationFile } from "../src/migrate";
import { LOCK_FIRST_MIGRATIONS } from "../src/migration-lock-plans";

let blank: BlankTestDatabase;
beforeAll(async () => {
  const acquired = await acquireBlankTestDatabase("ordinary-migration-lock-timeout");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  blank = acquired;
}, 180_000);
afterAll(async () => await blank?.release(), 60_000);

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Wait until some backend waits for (or, with granted, holds) `mode` on `table`. */
async function waitForLockRequest(
  sql: postgres.Sql,
  table: string,
  mode: string,
  granted = false,
): Promise<void> {
  for (let i = 0; i < 1_000; i++) {
    const [row] = await sql`
      SELECT 1 FROM pg_locks
      WHERE relation = to_regclass(${table}) AND mode = ${mode} AND granted = ${granted}
    `;
    if (row) return;
    await sleep(5);
  }
  throw new Error(`no backend ${granted ? "held" : "waited for"} ${mode} on ${table}`);
}

/** A session row, a reader that will write it, and a migration that locks it weakly then strongly. */
async function sessionsUpgradeFixture(sql: postgres.Sql, prefix: string, pause = "") {
  const sessions = `${prefix}_sessions`;
  await sql.unsafe(`
    CREATE TABLE ${sessions} (workspace_id uuid, id uuid, title text, PRIMARY KEY (workspace_id, id));
    INSERT INTO ${sessions} VALUES (gen_random_uuid(), gen_random_uuid(), 'a');
  `);
  if (!(await sql`SELECT to_regclass('schema_migrations') AS t`)[0]?.t)
    await sql`CREATE TABLE schema_migrations (name text PRIMARY KEY)`;
  // The shape of 1890: a foreign key to the table (SHARE ROW EXCLUSIVE), then
  // a policy on it (ACCESS EXCLUSIVE).
  const body = `CREATE TABLE ${prefix}_child (
  workspace_id uuid, session_id uuid,
  FOREIGN KEY (workspace_id, session_id) REFERENCES ${sessions}(workspace_id, id)
);${pause}
CREATE POLICY ${prefix}_policy ON ${sessions} USING (true);`;
  return { sessions, body };
}

describe("ordinary migration lock wait", () => {
  test("fails without partial DDL or receipt, releases its local setting, and retries", async () => {
    const locker = postgres(blank.databaseUrl, { max: 1 });
    const runner = postgres(blank.databaseUrl, { max: 1 });
    const file = "lock_wait_probe.sql";
    const body = `ALTER TABLE before_lock ADD COLUMN applied integer;
ALTER TABLE blocked ADD COLUMN applied integer;`;
    try {
      await runner.unsafe(`
        CREATE TABLE before_lock (id integer);
        CREATE TABLE blocked (id integer);
        CREATE TABLE schema_migrations (name text PRIMARY KEY);
      `);
      const apply = async () => {
        await executeMigrationFile(runner, file, body, { lockAttempts: 1 });
        await runner`INSERT INTO schema_migrations(name) VALUES (${file})`;
      };

      await locker.begin(async (tx) => {
        await tx`ALTER TABLE blocked ADD COLUMN held integer`;
        await expect(apply()).rejects.toMatchObject({ code: "55P03" });
        // The first ALTER and its preamble must have rolled back together.
        const [first] = await runner`
          SELECT COUNT(*)::int AS count FROM information_schema.columns
          WHERE table_name = 'before_lock' AND column_name = 'applied'
        `;
        expect(first?.count).toBe(0);
        expect(await runner`SELECT name FROM schema_migrations`).toHaveLength(0);
        const [setting] = await runner`SELECT current_setting('lock_timeout') AS value`;
        expect(setting?.value).toBe("0");
      });

      await apply();
      const columns = await runner`
        SELECT table_name FROM information_schema.columns
        WHERE table_name IN ('before_lock', 'blocked') AND column_name = 'applied'
        ORDER BY table_name
      `;
      expect(columns.map((row) => row.table_name)).toEqual(["before_lock", "blocked"]);
      expect([...(await runner`SELECT name FROM schema_migrations`)]).toEqual([{ name: file }]);
    } finally {
      await runner.end();
      await locker.end();
    }
  }, 180_000);

  test("reruns the whole body when a lock frees up after a short attempt gave up", async () => {
    const locker = postgres(blank.databaseUrl, { max: 1 });
    const runner = postgres(blank.databaseUrl, { max: 1 });
    const file = "lock_retry_probe.sql";
    try {
      await runner.unsafe(`
        CREATE TABLE retry_first (id integer);
        CREATE TABLE retry_blocked (id integer);
        CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY);
      `);
      let applied: Promise<void> | undefined;
      await locker.begin(async (tx) => {
        await tx`LOCK TABLE retry_blocked IN ACCESS EXCLUSIVE MODE`;
        applied = executeMigrationFile(
          runner,
          file,
          `ALTER TABLE retry_first ADD COLUMN applied integer;
ALTER TABLE retry_blocked ADD COLUMN applied integer;`,
          { recordApplied: true },
        );
        // Longer than the single 5 s wait the runner allowed before retries;
        // many 300 ms attempts give up while this lock is held.
        await sleep(6_000);
      });
      await applied;
      const columns = await runner`
        SELECT table_name FROM information_schema.columns
        WHERE table_name IN ('retry_first', 'retry_blocked') AND column_name = 'applied'
        ORDER BY table_name
      `;
      expect(columns.map((row) => row.table_name)).toEqual(["retry_blocked", "retry_first"]);
      expect([...(await runner`SELECT name FROM schema_migrations WHERE name = ${file}`)]).toEqual([
        { name: file },
      ]);
    } finally {
      await runner.end();
      await locker.end();
    }
  }, 180_000);

  test("a body with its own lock_timeout gets one wait, as before retries", async () => {
    const locker = postgres(blank.databaseUrl, { max: 1 });
    const runner = postgres(blank.databaseUrl, { max: 1 });
    try {
      await runner`CREATE TABLE own_timeout (id integer)`;
      await locker.begin(async (tx) => {
        await tx`LOCK TABLE own_timeout IN ACCESS EXCLUSIVE MODE`;
        const started = Date.now();
        const failure = await executeMigrationFile(
          runner,
          "own_timeout_probe.sql",
          "SET LOCAL lock_timeout = '1s';\nALTER TABLE own_timeout ADD COLUMN applied integer;",
        ).then(
          () => null,
          (error: unknown) => error,
        );
        // Rerunning would hold a queued ACCESS EXCLUSIVE for 1 s per attempt.
        expect(Date.now() - started).toBeLessThan(3_000);
        expect(failure).toMatchObject({ code: "55P03" });
        expect((failure as Error).message).toContain(
          "Migration own_timeout_probe.sql failed on a lock timeout after 1 attempt",
        );
      });
    } finally {
      await runner.end();
      await locker.end();
    }
  }, 180_000);

  test("the last attempt waits as long as the runner did before retries", async () => {
    const locker = postgres(blank.databaseUrl, { max: 1 });
    const runner = postgres(blank.databaseUrl, { max: 1 });
    try {
      await runner`CREATE TABLE final_wait (id integer)`;
      let applied: Promise<void> | undefined;
      await locker.begin(async (tx) => {
        await tx`LOCK TABLE final_wait IN ACCESS EXCLUSIVE MODE`;
        applied = executeMigrationFile(
          runner,
          "final_wait_probe.sql",
          "ALTER TABLE final_wait ADD COLUMN applied integer;",
          { lockAttempts: 2 },
        );
        // Longer than a 300 ms attempt plus its pause, shorter than 5 s.
        await sleep(2_000);
      });
      await applied;
      const [column] = await runner`
        SELECT COUNT(*)::int AS count FROM information_schema.columns
        WHERE table_name = 'final_wait' AND column_name = 'applied'
      `;
      expect(column?.count).toBe(1);
    } finally {
      await runner.end();
      await locker.end();
    }
  }, 180_000);

  test("a late own lock_timeout keeps the 5 s first wait; a comment mention is ignored", async () => {
    const locker = postgres(blank.databaseUrl, { max: 1 });
    const runner = postgres(blank.databaseUrl, { max: 1 });
    try {
      await runner`CREATE TABLE late_timeout (id integer)`;
      const bodies = {
        // Its first lock waits before its own SET LOCAL runs.
        "late_timeout_probe.sql":
          "ALTER TABLE late_timeout ADD COLUMN a integer;\nSET LOCAL lock_timeout = '5s';\nALTER TABLE late_timeout ADD COLUMN b integer;",
        // Only a comment: the runner's retries apply.
        "comment_timeout_probe.sql":
          "-- lock_timeout is left to the runner.\nALTER TABLE late_timeout ADD COLUMN c integer;",
      };
      for (const [file, body] of Object.entries(bodies)) {
        let applied: Promise<void> | undefined;
        await locker.begin(async (tx) => {
          await tx`LOCK TABLE late_timeout IN ACCESS EXCLUSIVE MODE`;
          applied = executeMigrationFile(runner, file, body);
          // Longer than a 300 ms attempt, shorter than 5 s.
          await sleep(1_000);
        });
        await applied;
      }
      const [column] = await runner`
        SELECT COUNT(*)::int AS count FROM information_schema.columns
        WHERE table_name = 'late_timeout' AND column_name IN ('a', 'b', 'c')
      `;
      expect(column?.count).toBe(3);
    } finally {
      await runner.end();
      await locker.end();
    }
  }, 180_000);

  test("a foreign key then a policy aborts a reader that then writes the table", async () => {
    const app = postgres(blank.databaseUrl, { max: 1 });
    const runner = postgres(blank.databaseUrl, { max: 1 });
    const observer = postgres(blank.databaseUrl, { max: 1 });
    try {
      const { sessions, body } = await sessionsUpgradeFixture(runner, "old_order");
      let migration: Promise<void> | undefined;
      const transaction = app.begin(async (tx) => {
        await tx.unsafe(`SELECT title FROM ${sessions}`);
        migration = executeMigrationFile(runner, "old_order_probe.sql", body, {
          lockAttempts: 1,
          lockFirst: [],
        });
        // The migration holds SHARE ROW EXCLUSIVE from the foreign key and
        // waits for ACCESS EXCLUSIVE behind this reader; writing now closes
        // the cycle, and PostgreSQL aborts the write at once.
        await waitForLockRequest(observer, sessions, "AccessExclusiveLock");
        await tx.unsafe(`UPDATE ${sessions} SET title = 'b'`);
      });
      await expect(transaction).rejects.toMatchObject({ code: "40P01" });
      await migration;
      const [row] = await observer.unsafe(`SELECT title FROM ${sessions}`);
      expect(row?.title).toBe("a");
    } finally {
      await observer.end();
      await runner.end();
      await app.end();
    }
  }, 180_000);

  test("taking the strongest lock first lets the reader write and the migration apply", async () => {
    const app = postgres(blank.databaseUrl, { max: 1 });
    const runner = postgres(blank.databaseUrl, { max: 1 });
    const observer = postgres(blank.databaseUrl, { max: 1 });
    try {
      const { sessions, body } = await sessionsUpgradeFixture(runner, "lock_first");
      let migration: Promise<void> | undefined;
      await app.begin(async (tx) => {
        await tx.unsafe(`SELECT title FROM ${sessions}`);
        migration = executeMigrationFile(runner, "lock_first_probe.sql", body, {
          lockFirst: [sessions],
          recordApplied: true,
        });
        // The migration waits for ACCESS EXCLUSIVE holding nothing on the
        // table, so the reader's write cannot close a cycle.
        await waitForLockRequest(observer, sessions, "AccessExclusiveLock");
        await tx.unsafe(`UPDATE ${sessions} SET title = 'b'`);
      });
      await migration;
      const [policy] = await observer`
        SELECT COUNT(*)::int AS count FROM pg_policies WHERE policyname = 'lock_first_policy'
      `;
      expect(policy?.count).toBe(1);
      const [row] = await observer.unsafe(`SELECT title FROM ${sessions}`);
      expect(row?.title).toBe("b");
      expect([
        ...(await observer`SELECT name FROM schema_migrations WHERE name = 'lock_first_probe.sql'`),
      ]).toHaveLength(1);
    } finally {
      await observer.end();
      await runner.end();
      await app.end();
    }
  }, 180_000);

  for (const [label, lockAttempts] of [
    ["fails a single attempt", 1],
    ["is rerun until it applies", undefined],
  ] as const)
    test(`a migration aborted as the deadlock victim ${label}`, async () => {
      const app = postgres(blank.databaseUrl, { max: 1 });
      const runner = postgres(blank.databaseUrl, { max: 1 });
      const observer = postgres(blank.databaseUrl, { max: 1 });
      const prefix = lockAttempts === 1 ? "victim_once" : "victim_rerun";
      const gate = lockAttempts === 1 ? 18_901 : 18_902;
      try {
        // The migration holds the foreign key's SHARE ROW EXCLUSIVE and waits
        // on this gate until the application's write queues behind it.
        const { sessions, body } = await sessionsUpgradeFixture(
          runner,
          prefix,
          // Its own lock_timeout keeps the gate wait from timing out; a
          // deadlock is still rerun.
          `\nSET LOCAL lock_timeout = '30s';\nSELECT pg_catalog.pg_advisory_xact_lock(${gate});`,
        );
        await observer`SELECT pg_catalog.pg_advisory_lock(${gate})`;
        let migration: Promise<unknown> | undefined;
        await app.begin(async (tx) => {
          await tx.unsafe(`SELECT title FROM ${sessions}`);
          migration = executeMigrationFile(runner, `${prefix}.sql`, body, {
            ...(lockAttempts === undefined ? {} : { lockAttempts }),
            lockFirst: [],
          }).then(
            () => null,
            (error: unknown) => error,
          );
          await waitForLockRequest(observer, sessions, "ShareRowExclusiveLock", true);
          const write = tx.unsafe(`UPDATE ${sessions} SET title = 'b'`).execute();
          await waitForLockRequest(observer, sessions, "RowExclusiveLock");
          // The policy's ACCESS EXCLUSIVE request now closes the cycle, and
          // PostgreSQL aborts the migration at once.
          await observer`SELECT pg_catalog.pg_advisory_unlock(${gate})`;
          await write;
        });
        const outcome = await migration;
        const [policy] = await observer`
          SELECT COUNT(*)::int AS count FROM pg_policies WHERE policyname = ${`${prefix}_policy`}
        `;
        if (lockAttempts === 1) {
          expect(outcome).toMatchObject({ code: "40P01" });
          expect(policy?.count).toBe(0);
        } else {
          expect(outcome).toBeNull();
          expect(policy?.count).toBe(1);
        }
      } finally {
        await observer.end();
        await runner.end();
        await app.end();
      }
    }, 180_000);

  test("1890 takes ACCESS EXCLUSIVE on sessions before its foreign key", async () => {
    expect(LOCK_FIRST_MIGRATIONS["1890_session_opening_search.sql"]).toEqual(["sessions"]);
    const sent: string[] = [];
    const recorder = {
      unsafe: async (text: string) => {
        sent.push(text);
      },
    } as unknown as postgres.Sql;
    await executeMigrationFile(recorder, "1890_session_opening_search.sql", "SELECT 1;");
    await executeMigrationFile(recorder, "1891_other.sql", "SELECT 1;");
    expect(sent[0]).toEndWith(`;\nLOCK TABLE "sessions" IN ACCESS EXCLUSIVE MODE;\nSELECT 1;`);
    expect(sent[1]).not.toContain("LOCK TABLE");
  });

  test("the shipped 1941 lets a turn that read its row write it, and applies", async () => {
    const file = "1941_session_turn_live_subscription_authority.sql";
    const body = readFileSync(new URL(`../drizzle/${file}`, import.meta.url), "utf8");
    const app = postgres(blank.databaseUrl, { max: 1 });
    const runner = postgres(blank.databaseUrl, { max: 1 });
    const observer = postgres(blank.databaseUrl, { max: 1 });
    try {
      // Only what 1941 names: the columns it checks and the two fences it pauses.
      await runner.unsafe(`
        CREATE SCHEMA IF NOT EXISTS opengeni_private;
        CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY);
        CREATE TABLE session_turns (
          id integer PRIMARY KEY, status text NOT NULL, subscription_authority jsonb,
          source text NOT NULL, initiator_kind text NOT NULL,
          initiator_subject_id text NOT NULL, initiator_context jsonb NOT NULL
        );
        CREATE TRIGGER session_tenancy_workspace_fence BEFORE UPDATE ON session_turns
          FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger();
        CREATE TRIGGER scheduled_turn_execution_immutable BEFORE UPDATE ON session_turns
          FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger();
        INSERT INTO session_turns VALUES (1, 'running', NULL, 'user', 'subject', 'a', '{}');
      `);
      let migration: Promise<void> | undefined;
      await app.begin(async (tx) => {
        await tx`SELECT status FROM session_turns WHERE id = 1`;
        migration = executeMigrationFile(runner, file, body, { recordApplied: true });
        // Settled below; keep a rejection from surfacing as unhandled first.
        migration.catch(() => {});
        await waitForLockRequest(observer, "session_turns", "AccessExclusiveLock");
        // PostgreSQL aborted this write (40P01) while the file created its
        // trigger before its ALTER TABLE.
        await tx`UPDATE session_turns SET status = 'completed' WHERE id = 1`;
      });
      await migration;
      expect([...(await observer`SELECT status FROM session_turns`)]).toEqual([
        { status: "completed" },
      ]);
      expect([
        ...(await observer`SELECT name FROM schema_migrations WHERE name = ${file}`),
      ]).toEqual([{ name: file }]);
    } finally {
      await observer.end();
      await runner.end();
      await app.end();
    }
  }, 180_000);

  test("a migration-specific SET LOCAL overrides the default within its body", async () => {
    const runner = postgres(blank.databaseUrl, { max: 1 });
    try {
      await runner`CREATE TABLE local_lock_override (value text)`;
      await executeMigrationFile(
        runner,
        "local_override_probe.sql",
        `SET LOCAL lock_timeout = '100ms';
INSERT INTO local_lock_override SELECT current_setting('lock_timeout');`,
      );
      expect([...(await runner`SELECT value FROM local_lock_override`)]).toEqual([
        { value: "100ms" },
      ]);
      const [setting] = await runner`SELECT current_setting('lock_timeout') AS value`;
      expect(setting?.value).toBe("0");
    } finally {
      await runner.end();
    }
  }, 180_000);
});
