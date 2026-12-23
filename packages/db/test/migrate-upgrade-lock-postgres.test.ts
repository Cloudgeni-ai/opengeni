import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireBlankTestDatabase, type BlankTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { migrate } from "../src/migrate";
import {
  UPGRADE_LOCK_KEY,
  acquireUpgradeLock,
  assertUpgradeLockHeld,
} from "../src/migration-upgrade-lock";

const GATE = 9_081_754;

let blank: BlankTestDatabase;
let observer: postgres.Sql;
let migrationsDirectory: string;

beforeAll(async () => {
  const acquired = await acquireBlankTestDatabase("migrate-upgrade-lock");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  blank = acquired;
  observer = postgres(blank.databaseUrl, { max: 1, onnotice: () => undefined });
  migrationsDirectory = await mkdtemp(join(tmpdir(), "opengeni-upgrade-lock-"));
  // The first upgrade stops inside this file, with the upgrade lock, until the
  // test has seen the second one ask for that lock.
  await writeFile(
    join(migrationsDirectory, "9001_table.sql"),
    `-- deployment-mode: rolling
SET LOCAL lock_timeout = '60s';
SELECT pg_advisory_xact_lock(${GATE});
CREATE TABLE upgrade_lock_probe (id integer);
`,
  );
  await writeFile(
    join(migrationsDirectory, "9002_index.sql"),
    `-- deployment-mode: rolling
-- opengeni:concurrent-index lock-timeout=5s
CREATE INDEX CONCURRENTLY IF NOT EXISTS upgrade_lock_probe_idx ON upgrade_lock_probe (id);
`,
  );
}, 180_000);

afterAll(async () => {
  await observer?.end();
  await blank?.release();
  if (migrationsDirectory) await rm(migrationsDirectory, { recursive: true });
}, 60_000);

beforeEach(async () => {
  await observer.unsafe(
    "DROP TABLE IF EXISTS upgrade_lock_probe; DROP TABLE IF EXISTS schema_migrations;",
  );
});

const upgrade = (): Promise<void> => {
  const run = migrate(blank.databaseUrl, undefined, { migrationsDirectory });
  // Attach rejection handling while the test observes the running upgrade.
  void run.catch(() => undefined);
  return run;
};

/** Poll until `probe` returns a value. */
async function eventually<T>(what: string, probe: () => Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value !== undefined) return value;
    await Bun.sleep(20);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** Migrator sessions whose latest statement asked for the upgrade lock. */
const sessionsAskingForLock = async (): Promise<number[]> =>
  (
    await observer<{ pid: number }[]>`
      select pid from pg_stat_activity
      where datname = current_database() and pid <> pg_backend_pid()
        and application_name like '%migrate%' and query ~* 'advisory_lock *\\('
        and query !~* 'xact'`
  ).map((row) => row.pid);

describe("parallel upgrades", () => {
  test("a waiting upgrade does not deadlock a concurrent index build", async () => {
    const gate = postgres(blank.databaseUrl, { max: 1 });
    try {
      await gate`select pg_advisory_lock(${GATE})`;
      const first = upgrade();
      await eventually("the first upgrade to hold the lock", async () => {
        const [row] = await observer`
          select 1 from pg_locks where locktype = 'advisory' and objid = ${GATE} and not granted`;
        return row;
      });
      const second = upgrade();
      await eventually(
        "the second upgrade to ask for the lock",
        async () => (await sessionsAskingForLock())[0],
      );
      await gate`select pg_advisory_unlock(${GATE})`;
      const outcomes = await Promise.allSettled([first, second]);
      expect(
        outcomes.map((outcome) =>
          outcome.status === "rejected" ? String(outcome.reason) : "applied",
        ),
      ).toEqual(["applied", "applied"]);
      const [index] = await observer`
        select indisvalid from pg_index where indexrelid = 'upgrade_lock_probe_idx'::regclass`;
      expect(index?.indisvalid).toBe(true);
    } finally {
      await gate.end();
    }
  }, 60_000);

  test("an upgrade that loses its connection stops instead of reconnecting", async () => {
    const holder = postgres(blank.databaseUrl, { max: 1 });
    try {
      await holder`select pg_advisory_lock(${UPGRADE_LOCK_KEY})`;
      const waiting = upgrade();
      const pid = await eventually(
        "the upgrade to wait",
        async () => (await sessionsAskingForLock())[0],
      );
      await observer`select pg_terminate_backend(${pid})`;
      await holder`select pg_advisory_unlock(${UPGRADE_LOCK_KEY})`;
      await expect(waiting).rejects.toThrow(/CONNECTION_|terminating connection/);
      const [ledger] = await observer`select to_regclass('schema_migrations') as name`;
      expect(ledger?.name).toBeNull();
    } finally {
      await holder.end();
    }
  }, 60_000);
});

describe("upgrade lock", () => {
  test("gives up at the limit while another upgrade holds the lock", async () => {
    const holder = postgres(blank.databaseUrl, { max: 1 });
    const waiter = postgres(blank.databaseUrl, { max: 1 });
    try {
      await acquireUpgradeLock(holder);
      await assertUpgradeLockHeld(holder);
      await expect(acquireUpgradeLock(waiter, 200)).rejects.toThrow(
        /upgrade lock within 0.2 seconds.*changed nothing/,
      );
      await expect(assertUpgradeLockHeld(waiter)).rejects.toThrow(/direct connection/);
    } finally {
      await Promise.all([holder.end(), waiter.end()]);
    }
  }, 30_000);

  test("gives up at the limit when the database stops answering", async () => {
    const target = new URL(blank.databaseUrl);
    const sockets: net.Socket[] = [];
    let frozen = false;
    const proxy = net.createServer((client) => {
      const server = net.connect(Number(target.port || 5432), target.hostname);
      sockets.push(client, server);
      client.on("data", (data) => frozen || server.write(data));
      server.on("data", (data) => frozen || client.write(data));
      for (const socket of [client, server]) socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
    const address = proxy.address() as net.AddressInfo;
    const url = new URL(blank.databaseUrl);
    url.hostname = "127.0.0.1";
    url.port = String(address.port);
    const sql = postgres(url.toString(), { max: 1 });
    try {
      await sql`select 1`;
      frozen = true;
      await expect(acquireUpgradeLock(sql, 200)).rejects.toThrow(/stopped answering/);
      await sql.end({ timeout: 0.2 });
    } finally {
      for (const socket of sockets) socket.destroy();
      proxy.close();
    }
  }, 30_000);
});
