import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { acquireBlankTestDatabase, type BlankTestDatabase } from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { executeMigrationFile } from "../src/migrate";

let blank: BlankTestDatabase;
beforeAll(async () => {
  const acquired = await acquireBlankTestDatabase("concurrent-index-readers");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  blank = acquired;
}, 180_000);
afterAll(async () => await blank?.release(), 60_000);

const header = "-- deployment-mode: rolling\n-- opengeni:concurrent-index lock-timeout=100ms\n";

describe("concurrent index snapshot waits", () => {
  test("waits past the historical timeout for a reader of another table", async () => {
    const runner = postgres(blank.databaseUrl, { max: 1 });
    const reader = postgres(blank.databaseUrl, { max: 1 });
    const observer = postgres(blank.databaseUrl, { max: 1 });
    const snapshotReady = Promise.withResolvers<void>();
    const releaseSnapshot = Promise.withResolvers<void>();
    let reading: Promise<unknown> | undefined;
    let building: Promise<unknown> | undefined;
    try {
      await runner.unsafe(`CREATE TABLE snapshot_source (id integer);
        CREATE TABLE index_target (id integer);
        INSERT INTO index_target SELECT generate_series(1, 1000);`);
      await runner`set lock_timeout = '250ms'`;
      const [backend] = await runner`select pg_backend_pid() as pid`;
      reading = reader.begin("isolation level repeatable read", async (tx) => {
        await tx`select * from snapshot_source`;
        snapshotReady.resolve();
        await releaseSnapshot.promise;
      });
      await snapshotReady.promise;
      let completed = false;
      building = executeMigrationFile(
        runner,
        "reader_probe.sql",
        header +
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS reader_probe ON index_target (id) WHERE id > 0;",
      ).then(
        () => {
          completed = true;
        },
        (error: unknown) => {
          completed = true;
          throw error;
        },
      );
      // Attach rejection handling while observing the in-flight build.
      void building.catch(() => undefined);
      let waiting = false;
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        if (completed) break;
        const [progress] = await observer`
          select phase from pg_stat_progress_create_index where pid = ${backend!.pid}`;
        if (progress?.phase === "waiting for old snapshots") {
          waiting = true;
          break;
        }
        await Bun.sleep(10);
      }
      expect(waiting).toBe(true);
      await Bun.sleep(350);
      expect(completed).toBe(false);
      releaseSnapshot.resolve();
      await reading;
      await building;
      const [index] = await runner`
        select indisvalid, indisready from pg_index where indexrelid = 'reader_probe'::regclass`;
      expect(index).toMatchObject({ indisvalid: true, indisready: true });
      const [setting] = await runner`select current_setting('lock_timeout') as value`;
      expect(setting?.value).toBe("250ms");
    } finally {
      releaseSnapshot.resolve();
      await reading?.catch(() => undefined);
      await building?.catch(() => undefined);
      await Promise.all([runner.end(), reader.end(), observer.end()]);
    }
  }, 180_000);

  test("restores settings after failure and rebuilds an invalid index on retry", async () => {
    const runner = postgres(blank.databaseUrl, { max: 1 });
    try {
      await runner.unsafe(
        "CREATE TABLE duplicate_target (id integer); INSERT INTO duplicate_target VALUES (1), (1);",
      );
      await runner`set lock_timeout = '250ms'`;
      const statement =
        header +
        "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS duplicate_probe ON duplicate_target (id);";
      await expect(
        executeMigrationFile(runner, "duplicate_probe.sql", statement),
      ).rejects.toMatchObject({ code: "23505" });
      const [failed] = await runner`
        select indisvalid from pg_index where indexrelid = 'duplicate_probe'::regclass`;
      expect(failed?.indisvalid).toBe(false);
      const [setting] = await runner`select current_setting('lock_timeout') as value`;
      expect(setting?.value).toBe("250ms");
      await runner`delete from duplicate_target where ctid in (select ctid from duplicate_target limit 1)`;
      await executeMigrationFile(runner, "duplicate_probe.sql", statement);
      const [rebuilt] = await runner`
        select indisvalid from pg_index where indexrelid = 'duplicate_probe'::regclass`;
      expect(rebuilt?.indisvalid).toBe(true);
      await executeMigrationFile(runner, "duplicate_probe.sql", statement);
    } finally {
      await runner.end();
    }
  }, 180_000);

  test("drops an index while a transaction still reads its table", async () => {
    const runner = postgres(blank.databaseUrl, { max: 1 });
    const reader = postgres(blank.databaseUrl, { max: 1 });
    const observer = postgres(blank.databaseUrl, { max: 1 });
    const readerReady = Promise.withResolvers<void>();
    const releaseReader = Promise.withResolvers<void>();
    let reading: Promise<unknown> | undefined;
    let dropping: Promise<unknown> | undefined;
    try {
      await runner.unsafe(`CREATE TABLE drop_target (id integer);
        CREATE INDEX retired_probe ON drop_target (id);`);
      await runner`set lock_timeout = '250ms'`;
      reading = reader.begin(async (tx) => {
        await tx`select * from drop_target`;
        readerReady.resolve();
        await releaseReader.promise;
      });
      await readerReady.promise;
      let completed = false;
      dropping = executeMigrationFile(
        runner,
        "retired_probe.sql",
        `${header}DROP INDEX CONCURRENTLY IF EXISTS retired_probe;`,
      ).finally(() => {
        completed = true;
      });
      void dropping.catch(() => undefined);
      const deadline = Date.now() + 10_000;
      let retired = false;
      while (Date.now() < deadline) {
        if (completed) break;
        const [index] = await observer`
          select indisvalid from pg_index where indexrelid = 'retired_probe'::regclass`;
        retired = index?.indisvalid === false;
        if (retired) break;
        await Bun.sleep(10);
      }
      expect(retired).toBe(true);
      // Past the caller's own lock timeout it still waits for the reader, and
      // nobody else waits for it.
      await Bun.sleep(350);
      expect(completed).toBe(false);
      await observer`set lock_timeout = '250ms'`;
      await observer`insert into drop_target values (1)`;
      expect(await observer`select id from drop_target`).toHaveLength(1);
      releaseReader.resolve();
      await reading;
      await dropping;
      const [gone] = await runner`select to_regclass('retired_probe') as name`;
      expect(gone?.name).toBeNull();
      const [setting] = await runner`select current_setting('lock_timeout') as value`;
      expect(setting?.value).toBe("250ms");
    } finally {
      releaseReader.resolve();
      await reading?.catch(() => undefined);
      await dropping?.catch(() => undefined);
      await Promise.all([runner.end(), reader.end(), observer.end()]);
    }
  }, 180_000);

  test("finishes a drop that was interrupted", async () => {
    const runner = postgres(blank.databaseUrl, { max: 1 });
    const reader = postgres(blank.databaseUrl, { max: 1 });
    const readerReady = Promise.withResolvers<void>();
    const releaseReader = Promise.withResolvers<void>();
    let reading: Promise<unknown> | undefined;
    try {
      await runner.unsafe(`CREATE TABLE interrupted_target (id integer);
        CREATE INDEX interrupted_probe ON interrupted_target (id);`);
      reading = reader.begin(async (tx) => {
        await tx`select * from interrupted_target`;
        readerReady.resolve();
        await releaseReader.promise;
      });
      await readerReady.promise;
      const statement = `${header}DROP INDEX CONCURRENTLY IF EXISTS interrupted_probe;`;
      const left = async () =>
        await runner`
        select indisvalid from pg_index where indexrelid = to_regclass('interrupted_probe')`;
      await runner`set statement_timeout = '1s'`;
      await expect(
        executeMigrationFile(runner, "interrupted_probe.sql", statement),
      ).rejects.toMatchObject({ code: "57014" });
      expect(await left()).toMatchObject([{ indisvalid: false }]);

      releaseReader.resolve();
      await reading;
      await runner`set statement_timeout = 0`;
      await executeMigrationFile(runner, "interrupted_probe.sql", statement);
      expect(await left()).toHaveLength(0);
    } finally {
      releaseReader.resolve();
      await reading?.catch(() => undefined);
      await Promise.all([runner.end(), reader.end()]);
    }
  }, 180_000);

  test("a repeated drop leaves another installation's index alone", async () => {
    const runner = postgres(blank.databaseUrl, { max: 1 });
    try {
      await runner.unsafe(`CREATE SCHEMA first_install; CREATE SCHEMA second_install;
        CREATE TABLE first_install.records (id integer);
        CREATE TABLE second_install.records (id integer);
        CREATE INDEX shared_name ON first_install.records (id);
        CREATE INDEX shared_name ON second_install.records (id);`);
      await runner`set search_path = first_install, second_install`;
      const statement = `${header}DROP INDEX CONCURRENTLY IF EXISTS shared_name;`;
      const left = async () =>
        (
          await runner`select schemaname from pg_indexes where indexname = 'shared_name' order by 1`
        ).map((row) => row.schemaname);
      await executeMigrationFile(runner, "shared_name.sql", statement);
      expect(await left()).toEqual(["second_install"]);
      await executeMigrationFile(runner, "shared_name.sql", statement);
      expect(await left()).toEqual(["second_install"]);
    } finally {
      await runner.end();
    }
  }, 180_000);

  test("rebuilds an invalid index on a table in another schema", async () => {
    const runner = postgres(blank.databaseUrl, { max: 1 });
    try {
      await runner.unsafe(`CREATE SCHEMA other_private;
        CREATE TABLE other_private.duplicate_target (id integer);
        INSERT INTO other_private.duplicate_target VALUES (1), (1);`);
      const statement =
        header +
        "CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS other_probe ON other_private.duplicate_target (id);";
      await expect(
        executeMigrationFile(runner, "other_probe.sql", statement),
      ).rejects.toMatchObject({ code: "23505" });
      const valid = async () =>
        (
          await runner`
            select indisvalid from pg_index
            where indexrelid = 'other_private.other_probe'::regclass`
        )[0]?.indisvalid;
      expect(await valid()).toBe(false);
      await runner`
        delete from other_private.duplicate_target
        where ctid in (select ctid from other_private.duplicate_target limit 1)`;
      // The retry finds the failed index in the table's schema and rebuilds it.
      await executeMigrationFile(runner, "other_probe.sql", statement);
      expect(await valid()).toBe(true);
    } finally {
      await runner.end();
    }
  }, 180_000);
});
