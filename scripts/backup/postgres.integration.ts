import { test, expect } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

// Explicit operator integration lane; never connects to an existing server.
const integration = process.env.OPENGENI_BACKUP_REAL_DB === "1" ? test : test.skip;

/** A throwaway server with a source database, an empty backup repository, and tools for both. */
function prepare(root: string) {
  const data = join(root, "postgres"),
    socket = join(root, "socket"),
    repository = join(root, "repository");
  mkdirSync(socket);
  const invoke = (binary: string, args: string[], env = process.env) =>
    execFileSync(binary, args, { env, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] });
  // A throwaway server: nothing here tests a crash, so skip the disk syncs.
  invoke("initdb", [
    "--no-sync",
    "-D",
    data,
    "-A",
    "trust",
    "--no-locale",
    "-E",
    "UTF8",
    "-U",
    "backup_admin",
  ]);
  invoke("pg_ctl", [
    "-D",
    data,
    "-l",
    join(root, "postgres.log"),
    "-o",
    `-h '' -k ${socket} -p 5432 -c fsync=off -c full_page_writes=off -c synchronous_commit=off`,
    "-w",
    "start",
  ]);
  const pgEnv = { ...process.env, PGHOST: socket, PGPORT: "5432", PGUSER: "backup_admin" };
  invoke("createdb", ["source"], pgEnv);
  invoke("createdb", ["recovery"], pgEnv);
  invoke("createdb", ["pristine"], pgEnv);
  invoke("createdb", ["ordered"], pgEnv);
  invoke(
    "psql",
    [
      "-d",
      "source",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      // About 52 MB of varied rows, so restic's content-defined chunks can deduplicate.
      // Each repository draws its own chunk boundaries (0.5 to 8 MB apart), so the
      // sizes below vary by run: this much data keeps them clear of their limits.
      "CREATE ROLE backup_reader; CREATE ROLE backup_owner; CREATE TABLE records (id integer primary key, body text); INSERT INTO records SELECT i, (SELECT string_agg(md5(i::text || '-' || j), '') FROM generate_series(1,20) j) FROM generate_series(1,80000) i; ALTER TABLE records OWNER TO backup_owner; ALTER TABLE records ENABLE ROW LEVEL SECURITY; ALTER TABLE records FORCE ROW LEVEL SECURITY; CREATE POLICY records_reader ON records FOR SELECT TO backup_reader USING (true); GRANT SELECT ON records TO backup_reader; CREATE FUNCTION recovery_owner() RETURNS name LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS 'SELECT current_user'; ALTER FUNCTION recovery_owner() OWNER TO backup_owner;",
    ],
    pgEnv,
  );
  // An index on a second disk, which a recovery server need not have.
  const tablespace = join(root, "tablespace");
  mkdirSync(tablespace, { mode: 0o700 });
  invoke(
    "psql",
    ["-d", "source", "-c", `CREATE TABLESPACE second LOCATION '${tablespace}'`],
    pgEnv,
  );
  invoke(
    "psql",
    ["-d", "source", "-c", "CREATE INDEX records_body ON records (md5(body)) TABLESPACE second"],
    pgEnv,
  );
  const indexTablespace = (db: string) =>
    invoke(
      "psql",
      [
        "-d",
        db,
        "-Atc",
        "SELECT coalesce(tablespace, 'default') FROM pg_indexes WHERE indexname = 'records_body'",
      ],
      pgEnv,
    ).trim();
  expect(indexTablespace("source")).toBe("second");
  const password = join(root, "restic-password");
  writeFileSync(password, "integration password\n", { mode: 0o600 });
  const services = join(root, "pg_service.conf");
  writeFileSync(
    services,
    ["source", "recovery", "pristine", "ordered"]
      .map((db) => `[${db}]\nhost=${socket}\nport=5432\nuser=backup_admin\ndbname=${db}\n`)
      .join(""),
    { mode: 0o600 },
  );
  const configPath = join(root, "config.json");
  writeFileSync(
    configPath,
    JSON.stringify({
      repository,
      passwordFile: password,
      stateDirectory: join(root, "state"),
      timeZone: "UTC",
      databases: [{ name: "source", service: "source" }],
      rolesService: "source",
    }),
  );
  const env = { ...process.env, PGSERVICEFILE: services };
  // Service-scoped authentication may allow only the configured database.
  // pg_dumpall must not silently select postgres/template1 instead.
  writeFileSync(
    join(data, "pg_hba.conf"),
    "local source all trust\nlocal recovery all trust\nlocal pristine all trust\nlocal ordered all trust\nlocal all all reject\n",
  );
  invoke("psql", ["-d", "source", "-Atc", "SELECT pg_reload_conf()"], pgEnv);
  const cli = (mode: string, extra: string[] = [], extraEnv: NodeJS.ProcessEnv = {}) =>
    spawnSync(
      process.execPath,
      [join(import.meta.dir, "../backup.ts"), mode, "--config", configPath, ...extra],
      { env: { ...env, ...extraEnv }, encoding: "utf8" },
    );
  expect(cli("init").status).toBe(0);
  // A restore whose stored data cannot be read in full must say why and
  // leave the empty target empty, even when everything the restore needs
  // had arrived. Each case is undone, so a later restore succeeds.
  const restic = (...args: string[]) =>
    execFileSync("restic", ["-r", repository, "--password-file", password, ...args], {
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  const pristineArgs = [
    "--database",
    "source",
    "--target-service",
    "pristine",
    "--confirm-restore",
  ];
  const refused = (extraEnv: NodeJS.ProcessEnv = {}) => {
    const attempt = cli("restore", pristineArgs, extraEnv);
    expect(attempt.status).not.toBe(0);
    // A runner that was killed leaves its database session to end by itself.
    for (let i = 0; i < 100; i++) {
      if (
        invoke(
          "psql",
          [
            "-d",
            "source",
            "-Atc",
            "SELECT count(*) FROM pg_stat_activity WHERE datname = 'pristine'",
          ],
          pgEnv,
        ).trim() === "0"
      )
        break;
      Bun.sleepSync(100);
    }
    expect(
      invoke(
        "psql",
        [
          "-d",
          "pristine",
          "-Atc",
          "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname = 'public'",
        ],
        pgEnv,
      ).trim(),
    ).toBe("0");
    return attempt.stderr;
  };
  /** The pack holding a stored file's last bytes, and where they are in it. */
  const lastBlob = (snapshot: string, name: string) => {
    const { nodes } = JSON.parse(restic("cat", "tree", snapshot)) as {
      nodes: { name: string; content: string[] }[];
    };
    const id = nodes.find((node) => node.name === name)!.content.at(-1)!;
    for (const index of restic("list", "index").trim().split("\n")) {
      const { packs } = JSON.parse(restic("cat", "index", index)) as {
        packs: { id: string; blobs: { id: string; offset: number }[] }[];
      };
      for (const pack of packs)
        for (const blob of pack.blobs)
          if (blob.id === id)
            return {
              path: join(repository, "data", pack.id.slice(0, 2), pack.id),
              offset: blob.offset,
            };
    }
    throw Error(`No pack holds ${id}`);
  };
  // Stands in for restic only while it reads a stored file back. LATE closes
  // its output and fails only later, so a restore that takes the end of the
  // output for success has time to commit.
  const realRestic = invoke("sh", ["-c", "command -v restic"]).trim();
  const shim = join(root, "shim");
  mkdirSync(shim);
  writeFileSync(
    join(shim, "restic"),
    `#!/bin/sh\nif [ "$1" != dump ] || { [ -n "$ONLY" ] && [ "$3" != "$ONLY" ]; }; then exec '${realRestic}' "$@"; fi\n'${realRestic}' "$@" | head -c "$BYTES"\n[ -n "$LATE" ] && { exec >&-; sleep "$LATE"; }\n[ "$THEN" = kill ] && kill -9 $$\n[ "$THEN" = orphan ] && kill -9 $PPID\necho 'Fatal: connection to storage lost' >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  const interrupted = (bytes: number, then: "kill" | "exit" | "orphan", only = "", late = "") =>
    refused({
      PATH: `${shim}:${process.env.PATH}`,
      BYTES: String(bytes),
      THEN: then,
      ONLY: only,
      LATE: late,
    });
  const unreadable = (snapshot: string, name: string) => {
    const { path, offset } = lastBlob(snapshot, name);
    const intact = readFileSync(path);
    const damaged = Buffer.from(intact);
    damaged[offset + 20] = damaged[offset + 20]! ^ 1;
    chmodSync(path, 0o600);
    writeFileSync(path, damaged);
    expect(refused()).toMatch(/^restic failed \(1\): .*ciphertext verification failed/m);
    rmSync(path);
    expect(refused()).toMatch(/^restic failed \(1\): .*(no such file|does not exist)/m);
    writeFileSync(path, intact);
  };
  return {
    repository,
    invoke,
    pgEnv,
    indexTablespace,
    password,
    configPath,
    env,
    cli,
    refused,
    interrupted,
    unreadable,
  };
}
async function withBackup(use: (backup: ReturnType<typeof prepare>) => Promise<void>) {
  const root = mkdtempSync(join(tmpdir(), "opengeni-backup-postgres-"));
  try {
    await use(prepare(root));
  } finally {
    const data = join(root, "postgres");
    if (existsSync(join(data, "postmaster.pid")))
      execFileSync("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"], { stdio: "ignore" });
    rmSync(root, { recursive: true, force: true });
  }
}

integration(
  "real PostgreSQL + restic round-trip preserves rows/grants/owners, stores unchanged data once and refuses an unreadable archive",
  () =>
    withBackup(
      async ({
        invoke,
        pgEnv,
        indexTablespace,
        password,
        cli,
        refused,
        interrupted,
        unreadable,
      }) => {
        const backup = cli("run");
        expect(backup.stderr).toBe("");
        expect(backup.status).toBe(0);
        expect(cli("verify").status).toBe(0);
        // A night with a small change stores far less than the archive again.
        invoke(
          "psql",
          ["-d", "source", "-c", "UPDATE records SET body = body || 'x' WHERE id = 1"],
          pgEnv,
        );
        const next = cli("run");
        expect(next.status).toBe(0);
        const result = JSON.parse(next.stdout.trim().split("\n").at(-1)!) as {
          files: { name: string; snapshot: string; bytes: number; added: number }[];
        };
        const archive = result.files.find((f) => f.name === "source.dump")!;
        expect(archive.added).toBeLessThan(archive.bytes / 4);
        unreadable(archive.snapshot, archive.name);
        expect(interrupted(Math.floor(archive.bytes / 2), "exit")).toContain(
          "restic failed (1): Fatal: connection to storage lost",
        );
        // The whole archive arrived, and only then restic failed.
        expect(interrupted(archive.bytes, "exit", "", "3")).toContain("restic failed (1)");
        expect(interrupted(archive.bytes, "kill", "", "3")).toContain("restic failed (SIGKILL)");
        writeFileSync(password, "another password\n");
        expect(refused()).toContain("Wrong backup repository password");
        writeFileSync(password, "integration password\n");

        const restoreArgs = [
          "--database",
          "source",
          "--target-service",
          "recovery",
          "--confirm-restore",
        ];
        const restored = cli("restore", restoreArgs);
        expect(restored.stderr).toBe("");
        expect(restored.status).toBe(0);
        expect(indexTablespace("recovery")).toBe("default");
        expect(
          invoke(
            "psql",
            ["-d", "recovery", "-Atc", "SELECT count(*),sum(length(body)) FROM records"],
            pgEnv,
          ).trim(),
        ).toBe("80000|51200001");
        expect(
          invoke(
            "psql",
            [
              "-d",
              "recovery",
              "-Atc",
              "SELECT has_table_privilege('backup_reader','records','SELECT')",
            ],
            pgEnv,
          ).trim(),
        ).toBe("t");
        expect(
          invoke(
            "psql",
            [
              "-d",
              "recovery",
              "-Atc",
              "SELECT pg_get_userbyid(relowner),relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='records'::regclass; SELECT recovery_owner(); SET ROLE backup_reader; SELECT count(*) FROM records;",
            ],
            pgEnv,
          ).trim(),
        ).toBe("backup_owner|t|t\nbackup_owner\nSET\n80000");
        // A target that already holds data is refused.
        expect(cli("restore", restoreArgs).status).not.toBe(0);
      },
    ),
  240000,
);

integration(
  "ordered tables restore the same rows, store only what changed and reject corruption",
  () =>
    withBackup(
      async ({
        repository,
        invoke,
        pgEnv,
        indexTablespace,
        password,
        configPath,
        env,
        cli,
        refused,
        interrupted,
        unreadable,
      }) => {
        // Ordered tables. Sessions write rows interleaved, and whole sessions are
        // later deleted while new ones fill the freed space, so physical row order
        // moves throughout the table; in key order only the changed sessions move.
        invoke(
          "psql",
          [
            "-d",
            "source",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            "CREATE TABLE events (session integer, seq integer, body text, body_length integer GENERATED ALWAYS AS (length(body)) STORED, PRIMARY KEY (session, seq)); CREATE TABLE events_physical (LIKE events INCLUDING ALL); INSERT INTO events (session, seq, body) SELECT s, q, (SELECT string_agg(md5(s || '/' || q || '/' || j), '') FROM generate_series(1, 12) j) FROM generate_series(1, 120) q, generate_series(1, 2000) s ORDER BY q, s; INSERT INTO events_physical (session, seq, body) SELECT session, seq, body FROM events; ALTER TABLE events OWNER TO backup_owner; ALTER TABLE events ENABLE ROW LEVEL SECURITY; ALTER TABLE events FORCE ROW LEVEL SECURITY; CREATE POLICY events_reader ON events FOR SELECT TO backup_reader USING (true); GRANT SELECT ON events TO backup_reader; CREATE INDEX events_body_length ON events (body_length); CREATE TABLE events_extra () INHERITS (events); INSERT INTO events_extra (session, seq, body) VALUES (5000, 1, 'child'), (5000, 2, 'child'); CREATE TABLE lines (\"order\" integer, id integer, PRIMARY KEY (\"order\", id)); INSERT INTO lines SELECT i % 7, i FROM generate_series(1, 100) i; CREATE TABLE notes (tag text, id integer); INSERT INTO notes SELECT CASE WHEN i % 5 = 0 THEN NULL ELSE chr(97 + i % 26) END, i FROM generate_series(1, 500) i; CREATE TABLE multibyte (id text PRIMARY KEY, \"ñ\" integer); INSERT INTO multibyte SELECT repeat('å', 493) || lpad(i::text, 6, '0'), i FROM generate_series(1, 12000) i; CREATE TABLE ranked (rank integer PRIMARY KEY, total integer); INSERT INTO ranked SELECT i, i * 3 FROM generate_series(1, 5000) i; CREATE TABLE fixed (code char(2), flags bit(3), seq integer, PRIMARY KEY (code, flags, seq)); INSERT INTO fixed SELECT c, f, i FROM unnest(ARRAY['a', 'ab', 'ac']::char(2)[]) c CROSS JOIN unnest(ARRAY['001', '100', '101']::bit(3)[]) f CROSS JOIN generate_series(1, 8) i; CREATE TYPE grade AS ENUM ('low', 'mid', 'high'); CREATE FUNCTION grade_from_text(text) RETURNS grade LANGUAGE sql IMMUTABLE AS 'SELECT ''low''::grade'; CREATE CAST (text AS grade) WITH FUNCTION grade_from_text(text); CREATE TABLE graded (level grade, id integer, PRIMARY KEY (level, id)); INSERT INTO graded SELECT (ARRAY['low', 'mid', 'high']::grade[])[1 + i % 3], i FROM generate_series(1, 300) i;",
          ],
          pgEnv,
        );
        writeFileSync(
          configPath,
          JSON.stringify({
            ...JSON.parse(readFileSync(configPath, "utf8")),
            databases: [
              {
                name: "source",
                service: "source",
                // Up to eight range reads at once, across all ordered tables.
                streams: 8,
                orderedTables: [
                  // Read as key ranges in parallel streams, joined in key order.
                  { table: "public.events", key: ["session", "seq"] },
                  // A key column that is a keyword.
                  { table: "public.lines", key: ["order", "id"] },
                  // A key column that allows NULL: read in one stream, no row lost.
                  { table: "public.notes", key: ["tag", "id"] },
                  // Keys and a column name of multi-byte characters: the plan is
                  // far longer than one output chunk, so a character split across
                  // chunks would corrupt its boundaries.
                  { table: "public.multibyte", key: ["id"] },
                  // A key column named like the plan's own aliases.
                  { table: "public.ranked", key: ["rank"] },
                  // Key types with modifiers: a bare character or bit cast would
                  // cut boundaries to one character and reorder the ranges.
                  { table: "public.fixed", key: ["code", "flags", "seq"] },
                  // A key whose text form does not read back as the same value:
                  // read in one stream.
                  { table: "public.graded", key: ["level", "id"] },
                ],
              },
            ],
          }),
        );
        const orderedRun = cli("run");
        expect(orderedRun.stderr).toBe("");
        expect(orderedRun.status).toBe(0);
        expect(orderedRun.stdout).toContain(
          "Reading public.notes in one stream: a key column allows NULL",
        );
        expect(orderedRun.stdout).toContain(
          "Reading public.graded in one stream: a sampled boundary does not read back as the same key value",
        );
        // Primary keys within the key identify each row; the nullable key does not.
        expect(orderedRun.stdout).toContain("The key of public.notes does not identify each row");
        expect(orderedRun.stdout).not.toContain("The key of public.events ");
        expect(orderedRun.stdout).not.toContain("The key of public.lines ");
        expect(orderedRun.stdout).not.toContain("The key of public.ranked ");
        // Split well beyond one range per stream.
        expect(
          Number(/Reading public\.events in (\d+) key ranges/.exec(orderedRun.stdout)?.[1]),
        ).toBeGreaterThan(20);
        for (const table of ["ranked", "multibyte", "lines", "fixed"])
          expect(
            Number(
              new RegExp(`Reading public\\.${table} in (\\d+) key ranges`).exec(
                orderedRun.stdout,
              )?.[1],
            ),
          ).toBeGreaterThan(20);
        expect(cli("verify").status).toBe(0);
        // The same rows read in one stream per table store the same bytes (taken
        // before the next run, since retention keeps one run per day).
        const tablesDigest = (output: string) => {
          const file = (
            JSON.parse(output.trim().split("\n").at(-1)!) as {
              files: { name: string; snapshot: string }[];
            }
          ).files.find((f) => f.name === "source.tables")!;
          const bytes = execFileSync(
            "restic",
            [
              "-r",
              repository,
              "--password-file",
              password,
              "dump",
              file.snapshot,
              "/source.tables",
            ],
            { maxBuffer: 512 * 1024 * 1024 },
          );
          return [bytes.length, createHash("sha256").update(bytes).digest("hex")];
        };
        const parallelDigest = tablesDigest(orderedRun.stdout);
        expect(parallelDigest[0]).toBeGreaterThan(10_000_000);
        const streamed = JSON.parse(readFileSync(configPath, "utf8"));
        writeFileSync(
          configPath,
          JSON.stringify({ ...streamed, databases: [{ ...streamed.databases[0], streams: 1 }] }),
        );
        const singleRun = cli("run");
        expect(singleRun.status).toBe(0);
        expect(singleRun.stdout).not.toContain("key ranges");
        writeFileSync(configPath, JSON.stringify(streamed));
        expect(tablesDigest(singleRun.stdout)).toEqual(parallelDigest);
        // A migration queued on an ordered table while ranges are read waits for
        // the run's held transaction, and range reads that wait behind it would
        // never finish. The run must fail at once instead, so the migration
        // proceeds. (The failed run is dropped, so retention is unaffected.)
        const blockedRun = spawn(
          process.execPath,
          [join(import.meta.dir, "../backup.ts"), "run", "--config", configPath],
          { env, stdio: "ignore" },
        );
        const blockedExit = new Promise<number | null>((resolve) =>
          blockedRun.on("exit", (code) => resolve(code)),
        );
        const migrated = invoke(
          "psql",
          [
            "-d",
            "source",
            "-X",
            "-q",
            "-At",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            // Wait (up to 60 s) for a range read of events, then lock like a migration.
            `DO $$ BEGIN FOR i IN 1..12000 LOOP PERFORM pg_stat_clear_snapshot(); EXIT WHEN EXISTS (SELECT 1 FROM pg_stat_activity WHERE state = 'active' AND query LIKE 'COPY (SELECT % FROM ONLY "public"."events" WHERE %'); PERFORM pg_sleep(0.005); END LOOP; END $$`,
            "-c",
            "SELECT extract(epoch FROM clock_timestamp())",
            "-c",
            "SET lock_timeout = '30s'",
            "-c",
            "BEGIN; LOCK TABLE events IN ACCESS EXCLUSIVE MODE; COMMIT;",
            "-c",
            "SELECT extract(epoch FROM clock_timestamp())",
          ],
          pgEnv,
        )
          .trim()
          .split("\n")
          .map((seconds) => Number(seconds) * 1000);
        const migratedAt = Date.now();
        expect(await blockedExit).not.toBe(0);
        // The migration waited only until the run gave up, and the run ended promptly.
        expect(migrated).toHaveLength(2);
        expect(migrated[1]! - migrated[0]!).toBeLessThan(10_000);
        expect(Date.now() - migratedAt).toBeLessThan(10_000);
        invoke(
          "psql",
          [
            "-d",
            "source",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            "DELETE FROM events WHERE session <= 20; DELETE FROM events_physical WHERE session <= 20",
            "-c",
            "VACUUM events, events_physical",
            "-c",
            "INSERT INTO events (session, seq, body) SELECT s, q, (SELECT string_agg(md5(s || '/' || q || '/' || j), '') FROM generate_series(1, 12) j) FROM generate_series(1, 120) q, generate_series(2001, 2020) s ORDER BY q, s; UPDATE events SET body = body || '!' WHERE seq = 120 AND session % 1000 = 0; INSERT INTO events_physical (session, seq, body) SELECT session, seq, body FROM ONLY events WHERE session > 2000 ORDER BY seq, session; UPDATE events_physical SET body = body || '!' WHERE seq = 120 AND session % 1000 = 0;",
          ],
          pgEnv,
        );
        const churned = cli("run");
        expect(churned.status).toBe(0);
        const churn = JSON.parse(churned.stdout.trim().split("\n").at(-1)!) as {
          files: { name: string; snapshot: string; bytes: number; added: number }[];
        };
        expect(churn.files.map((f) => f.name)).toEqual([
          "source.dump",
          "source.tables",
          "roles.sql",
        ]);
        // The same churn in the same rows: in physical order (in the archive) it
        // is stored again nearly in full; in key order only around the changes.
        const rows = churn.files.find((f) => f.name === "source.tables")!;
        const physical = churn.files.find((f) => f.name === "source.dump")!;
        expect(rows.added).toBeLessThan(rows.bytes / 3);
        expect(rows.added * 3).toBeLessThan(physical.added);
        expect(cli("verify").status).toBe(0);
        // The same for a restore in several parts: rows that cannot be read, and
        // restic failing in any part after all its bytes arrived.
        unreadable(rows.snapshot, rows.name);
        expect(interrupted(Math.floor(rows.bytes / 2), "exit", "/source.tables")).toContain(
          "restic failed (1)",
        );
        expect(interrupted(rows.bytes, "kill", "/source.tables", "3")).toContain(
          "restic failed (SIGKILL)",
        );
        expect(interrupted(physical.bytes, "exit", "/source.dump", "3")).toContain(
          "restic failed (1)",
        );
        // The runner itself is killed between parts, so psql's input just ends.
        interrupted(0, "orphan", "/source.tables");
        const orderedArgs = [
          "--database",
          "source",
          "--target-service",
          "ordered",
          "--confirm-restore",
        ];
        const orderedRestore = cli("restore", orderedArgs);
        expect(orderedRestore.stderr).toBe("");
        expect(orderedRestore.status).toBe(0);
        expect(indexTablespace("ordered")).toBe("default");
        const query = (db: string, sql: string) =>
          invoke("psql", ["-d", db, "-Atc", sql], pgEnv).trim();
        const fingerprint =
          "SELECT count(*), sum(length(body)), sum(body_length), md5(string_agg(session || '/' || seq || '/' || body, ',' ORDER BY session, seq)) FROM events";
        // Includes the inheritance child's rows, which must be restored once.
        expect(query("ordered", fingerprint)).toBe(query("source", fingerprint));
        const lines = 'SELECT count(*), sum("order" * id) FROM lines';
        expect(query("ordered", lines)).toBe(query("source", lines));
        const notes =
          "SELECT count(*), count(tag), md5(string_agg(coalesce(tag, '-') || id, ',' ORDER BY id)) FROM notes";
        expect(query("ordered", notes)).toBe(query("source", notes));
        expect(query("ordered", notes)).toStartWith("500|400|");
        const multibyte =
          "SELECT count(*), count(DISTINCT id), sum(\"ñ\"), md5(string_agg(id || '/' || \"ñ\", ',' ORDER BY id)) FROM multibyte";
        expect(query("ordered", multibyte)).toBe(query("source", multibyte));
        expect(query("ordered", multibyte)).toStartWith("12000|12000|72006000|");
        const ranked = "SELECT count(*), sum(rank), sum(total) FROM ranked";
        expect(query("ordered", ranked)).toBe(query("source", ranked));
        expect(query("ordered", ranked)).toBe("5000|12502500|37507500");
        const fixed =
          "SELECT count(*), count(DISTINCT (code, flags, seq)), md5(string_agg(code || '/' || flags::text || '/' || seq, ',' ORDER BY code, flags, seq)) FROM fixed";
        expect(query("ordered", fixed)).toBe(query("source", fixed));
        expect(query("ordered", fixed)).toStartWith("72|72|");
        const graded =
          "SELECT count(*), count(DISTINCT (level, id)), md5(string_agg(level::text || '/' || id, ',' ORDER BY level, id)) FROM graded";
        expect(query("ordered", graded)).toBe(query("source", graded));
        expect(query("ordered", graded)).toStartWith("300|300|");
        expect(query("ordered", "SELECT count(*),sum(length(body)) FROM records")).toBe(
          query("source", "SELECT count(*),sum(length(body)) FROM records"),
        );
        expect(
          query(
            "ordered",
            "SELECT pg_get_userbyid(relowner),relrowsecurity,relforcerowsecurity FROM pg_class WHERE oid='events'::regclass; SELECT count(*) FROM pg_indexes WHERE tablename='events'; SET ROLE backup_reader; SELECT count(*) FROM events;",
          ),
        ).toBe("backup_owner|t|t\n2\nSET\n240002");
        // A failed ordered restore leaves the target empty.
        expect(cli("restore", orderedArgs).status).not.toBe(0);
        // Flip a byte in every stored pack: restic's authentication must refuse
        // it, and the empty target must stay empty.
        const packs = join(repository, "data");
        for (const dir of readdirSync(packs))
          for (const name of readdirSync(join(packs, dir))) {
            const pack = join(packs, dir, name);
            const content = readFileSync(pack);
            content[20] = content[20]! ^ 1;
            chmodSync(pack, 0o600);
            writeFileSync(pack, content);
          }
        expect(cli("verify").status).not.toBe(0);
        expect(refused()).toContain("restic failed");
      },
    ),
  240000,
);
