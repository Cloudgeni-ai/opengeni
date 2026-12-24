import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireBlankTestDatabase, type BlankTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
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

/** A TCP proxy to the test database that passes on data `forward` accepts. */
async function startProxy(forward: (data: string | Buffer, client: net.Socket) => boolean) {
  const target = new URL(blank.databaseUrl);
  const sockets: net.Socket[] = [];
  let connections = 0;
  const proxy = net.createServer((client) => {
    connections += 1;
    const server = net.connect(Number(target.port || 5432), target.hostname);
    sockets.push(client, server);
    client.on("data", (data) => forward(data, client) && server.write(data));
    server.on("data", (data) => forward(data, client) && client.write(data));
    client.on("close", () => server.destroy());
    server.on("close", () => client.destroy());
    for (const socket of [client, server]) socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const url = new URL(blank.databaseUrl);
  url.hostname = "127.0.0.1";
  url.port = String((proxy.address() as net.AddressInfo).port);
  return {
    url: url.toString(),
    connections: () => connections,
    close: () => {
      for (const socket of sockets) socket.destroy();
      proxy.close();
    },
  };
}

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

  test("a backfill that loses its connection leaves no session behind", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-upgrade-lock-"));
    let lost = false;
    const proxy = await startProxy((data, client) => {
      if (lost || !data.includes("commit")) return true;
      lost = true;
      client.resetAndDestroy();
      return false;
    });
    try {
      await writeFile(
        join(directory, "9001_table.sql"),
        `-- deployment-mode: rolling
CREATE TABLE upgrade_lock_probe (id integer PRIMARY KEY, filled boolean);
INSERT INTO upgrade_lock_probe SELECT generate_series(1, 20);
`,
      );
      await writeFile(
        join(directory, "9002_backfill.sql"),
        `-- deployment-mode: rolling
-- opengeni:batched-backfill batch-size=10 lock-timeout=5s statement-timeout=30s
WITH target AS (SELECT id FROM upgrade_lock_probe WHERE filled IS NULL ORDER BY id LIMIT 10)
UPDATE upgrade_lock_probe SET filled = true FROM target
WHERE upgrade_lock_probe.id = target.id RETURNING upgrade_lock_probe.id
`,
      );
      await expect(
        migrate(proxy.url, undefined, { migrationsDirectory: directory }),
      ).rejects.toMatchObject({ code: "ECONNRESET" });
      expect(lost).toBe(true);
      // A replacement session would appear shortly after the failure.
      await Bun.sleep(500);
      expect(proxy.connections()).toBe(1);
      const left = await eventually("the lost session to end", async () => {
        const rows = await observer`
          select pid from pg_stat_activity
          where datname = current_database() and application_name like '%migrate%'`;
        return rows.length === 0 ? rows : undefined;
      });
      expect(left).toHaveLength(0);
    } finally {
      proxy.close();
      await rm(directory, { recursive: true });
    }
  }, 180_000);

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
  test("role provisioning waits for a running upgrade, then finishes", async () => {
    const appRole = `upgrade_lock_${crypto.randomUUID().slice(0, 8)}`;
    const holder = postgres(blank.databaseUrl, { max: 1 });
    let finished = false;
    try {
      await acquireUpgradeLock(holder);
      const provisioning = provisionRoles(blank.databaseUrl, {
        appRole,
        appPassword: "test-only",
      }).finally(() => {
        finished = true;
      });
      void provisioning.catch(() => undefined);
      await eventually("role provisioning to ask for the lock", async () => {
        const [row] = await observer`
          select 1 from pg_stat_activity
          where datname = current_database() and pid <> pg_backend_pid() and state = 'idle'
            and query like '%pg_try_advisory_lock%'
            and pid not in (select pid from pg_locks where locktype = 'advisory')`;
        return row ?? (finished ? {} : undefined);
      });
      expect(finished).toBe(false);
      const [role] = await observer`select 1 from pg_roles where rolname = ${appRole}`;
      expect(role).toBeUndefined();
      await holder`select pg_advisory_unlock(${UPGRADE_LOCK_KEY})`;
      expect((await provisioning).appRole).toBe(appRole);
    } finally {
      await holder.end();
      await observer.unsafe(
        `DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${appRole}') THEN
           DROP OWNED BY ${appRole}; DROP ROLE ${appRole}; END IF; END $$`,
      );
    }
  }, 60_000);

  test("an upgrade whose session lost the lock refuses the next migration", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opengeni-upgrade-lock-"));
    try {
      await writeFile(
        join(directory, "9001_release.sql"),
        `-- deployment-mode: rolling\nSELECT pg_advisory_unlock(${UPGRADE_LOCK_KEY});\n`,
      );
      await writeFile(
        join(directory, "9002_table.sql"),
        "-- deployment-mode: rolling\nCREATE TABLE upgrade_lock_probe (id integer);\n",
      );
      await expect(
        migrate(blank.databaseUrl, undefined, { migrationsDirectory: directory }),
      ).rejects.toThrow(/no longer holds the database upgrade lock/);
      const rows = await observer`select name from schema_migrations order by name`;
      expect(rows.map((row) => row.name)).toEqual(["9001_release.sql"]);
      const [table] = await observer`select to_regclass('upgrade_lock_probe') as name`;
      expect(table?.name).toBeNull();
    } finally {
      await rm(directory, { recursive: true });
    }
  }, 180_000);

  test("gives up at the limit while another upgrade holds the lock", async () => {
    const holder = postgres(blank.databaseUrl, { max: 1 });
    const waiter = postgres(blank.databaseUrl, { max: 1 });
    try {
      await acquireUpgradeLock(holder);
      await assertUpgradeLockHeld(holder);
      await expect(acquireUpgradeLock(waiter, { waitMs: 200 })).rejects.toThrow(
        /upgrade lock within 0.2 seconds.*changed nothing/,
      );
      await expect(assertUpgradeLockHeld(waiter)).rejects.toThrow(
        /set OPENGENI_MIGRATIONS_DATABASE_URL, or pass a direct URL to runMigrations\(\)\.$/,
      );
    } finally {
      await Promise.all([holder.end(), waiter.end()]);
    }
  }, 30_000);

  test("gives up at the limit when the database stops answering", async () => {
    let frozen = false;
    const proxy = await startProxy(() => !frozen);
    const sql = postgres(proxy.url, { max: 1 });
    try {
      await sql`select 1`;
      frozen = true;
      await expect(acquireUpgradeLock(sql, { waitMs: 200 })).rejects.toThrow(/stopped answering/);
      await sql.end({ timeout: 0.2 });
    } finally {
      proxy.close();
    }
  }, 30_000);
});
