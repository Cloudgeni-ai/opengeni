import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LOCK_FIRST_MIGRATIONS } from "../packages/db/src/migration-lock-plans";
import {
  HOT_TABLE_LOCKS_FROM_ORDINAL,
  HOT_TABLES,
  MIGRATIONS_DIR,
  ONLINE_SAFETY_FROM_ORDINAL,
  RULES,
  analyzeMigrationOnlineSafety,
  analyzeMigrationOnlineSafetyDirectory,
  type OnlineSafetyRule,
} from "./migration-online-safety";

const directories: string[] = [];
const reason = "This table has exactly one immutable configuration row";
const contract = "-- contract-step: release 1.2 stopped reading and writing this old shape";
const batch = "-- opengeni:batched-backfill batch-size=50 lock-timeout=1s statement-timeout=10s";
const boundedBatch =
  "WITH batch AS (SELECT id FROM t LIMIT 50) UPDATE t SET x=1 FROM batch WHERE t.id=batch.id RETURNING t.id;";
const rolling = (sql: string, header = "") => `-- deployment-mode: rolling\n${header}\n${sql}`;
const maintenance = (sql: string, header = "") =>
  `-- deployment-mode: maintenance\n${header}\n-- maintenance-justification: Previous workers cannot tolerate this one way protocol change\n${sql}`;
const findings = (sql: string) => analyzeMigrationOnlineSafety("5000_test.sql", sql);
const rules = (sql: string) => findings(sql).map((f) => f.rule);
function ledger(...files: string[]): string {
  const directory = mkdtempSync(join(tmpdir(), "online-safety-"));
  directories.push(directory);
  files.forEach((sql, i) => writeFileSync(join(directory, `${5000 + i}_test.sql`), sql));
  return directory;
}
afterEach(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

const violations: Record<OnlineSafetyRule, string> = {
  "nonconcurrent-index": rolling("CREATE INDEX idx ON t (id);"),
  "constraint-validation": rolling(
    "ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY (x) REFERENCES parent(id);",
  ),
  "table-rewrite": rolling("ALTER TABLE t ALTER COLUMN x TYPE bigint;", contract),
  "unbatched-data": rolling("UPDATE t SET x=1;"),
  "unannotated-contract": rolling("ALTER TABLE t DROP COLUMN old;"),
  "explicit-lock": rolling("LOCK TABLE t IN ACCESS EXCLUSIVE MODE;"),
  "multi-table-policy": rolling(
    "ALTER POLICY p ON t USING (true);\nCREATE POLICY q ON u USING (true);",
  ),
  "hot-table-lock-upgrade": rolling(
    "CREATE TABLE c (id uuid REFERENCES sessions(id));\nCREATE POLICY p ON sessions USING (true);",
  ),
  "hot-table-lock-timeout": rolling(
    "SET LOCAL lock_timeout = '10s';\nCREATE POLICY p ON sessions USING (true);",
  ),
  "maintenance-concurrent-index": maintenance("CREATE INDEX CONCURRENTLY idx ON t(id);"),
  "maintenance-batched-backfill": maintenance(boundedBatch, batch),
  "maintenance-unbatched-data": maintenance("DELETE FROM t;"),
};

describe("online-safety rules and exceptions", () => {
  for (const rule of Object.keys(RULES) as OnlineSafetyRule[]) {
    test(`${rule}: detects, explains repair, and accepts a justified exception`, () => {
      expect(rules(violations[rule])).toContain(rule);
      const detail = findings(violations[rule]).find((f) => f.rule === rule)!.detail;
      expect(detail).toContain(`-- online-safety-exception: ${rule}:`);
      expect(detail).toContain(RULES[rule]);
      // Preserve the runner directive on line two.
      const lines = violations[rule].split("\n");
      lines.splice(2, 0, `-- online-safety-exception: ${rule}: ${reason}`);
      expect(rules(lines.join("\n"))).not.toContain(rule);
    });
  }
  test("exceptions are per rule, repeated, case tolerant, and header-only", () => {
    const sql = "CREATE INDEX idx ON t(id); UPDATE t SET x=1;";
    expect(
      rules(rolling(sql, `-- ONLINE-SAFETY-EXCEPTION: NONCONCURRENT-INDEX: ${reason}`)),
    ).toEqual(["unbatched-data"]);
    expect(
      rules(
        rolling(
          sql,
          `-- online-safety-exception: nonconcurrent-index: ${reason}\n-- online-safety-exception: unbatched-data: ${reason}`,
        ),
      ),
    ).toEqual([]);
    expect(
      rules(
        rolling(
          `SELECT 1;\n-- online-safety-exception: nonconcurrent-index: ${reason}\nCREATE INDEX idx ON t(id);`,
        ),
      ),
    ).toEqual(["nonconcurrent-index"]);
    for (const value of [
      "small table",
      "TODO explain why this is safe later",
      "<a reason with enough words to pass>",
    ]) {
      expect(
        rules(rolling("UPDATE t SET x=1;", `-- online-safety-exception: unbatched-data: ${value}`)),
      ).toEqual(["unbatched-data"]);
    }
    expect(rules(rolling("SELECT 1;", "-- online-safety-exception: unknown-rule: typo"))).toEqual(
      [],
    );
  });
});

describe("online-safety SQL recognition", () => {
  test("indexes tolerate schema, quotes, case, comments and IF NOT EXISTS", () => {
    expect(
      rules(
        rolling(
          'cReAtE /* explanation */ UNIQUE INDEX IF NOT EXISTS "idx" ON ONLY "public" . "t" (id);',
        ),
      ),
    ).toEqual(["nonconcurrent-index"]);
    expect(rules(rolling("CREATE INDEX ON t(id);"))).toEqual(["nonconcurrent-index"]);
    expect(
      rules(
        rolling(
          "CREATE INDEX CONCURRENTLY IF NOT EXISTS idx ON t(id);",
          "-- opengeni:concurrent-index lock-timeout=5s",
        ),
      ),
    ).toEqual([]);
    expect(rules(maintenance("CREATE INDEX idx ON t(id);"))).toEqual([]);
  });
  test("same-file new tables are exempt, existing IF NOT EXISTS targets are not", () => {
    expect(
      rules(
        rolling(
          'CREATE TABLE "a.b" (id int); CREATE INDEX idx ON "public"."a.b" (id); ALTER TABLE "a.b" ADD CHECK(id>0); UPDATE "a.b" SET id=1; TRUNCATE "a.b"; CLUSTER "a.b" USING idx;',
        ),
      ),
    ).toEqual([]);
    expect(
      rules(rolling("CREATE TABLE IF NOT EXISTS t(id int); CREATE INDEX idx ON t(id);")),
    ).toEqual(["nonconcurrent-index"]);
    expect(rules(rolling("DROP TABLE t; CREATE TABLE t(id int);"))).toEqual([
      "unannotated-contract",
    ]);
    expect(rules(rolling("CREATE TABLE t(id int); CREATE INDEX idx ON other.t(id);"))).toEqual([
      "nonconcurrent-index",
    ]);
  });
  test("dynamic policy changes must target one constant table", () => {
    // The body of the first owner-guard migration, which rewrote the policies
    // of every matching table in one transaction.
    const everyTable = `DO $migration$
DECLARE
  replacement constant text := '(((CURRENT_USER)::text = \\2) AND \\1((CURRENT_USER)::text, \\2, \\3))';
  policy record;
BEGIN
  FOR policy IN
    SELECT DISTINCT pol.polname, pol.polrelid::regclass::text AS relation,
      pg_get_expr(pol.polqual, pol.polrelid) AS qual
    FROM pg_policy pol
    ORDER BY relation, pol.polname
  LOOP
    EXECUTE format('ALTER POLICY %I ON %s %s', policy.polname, policy.relation,
      format('USING (%s)', regexp_replace(policy.qual, 'x', replacement, 'g')));
  END LOOP;
END
$migration$;`;
    expect(rules(rolling(everyTable))).toEqual(["multi-table-policy"]);
    const oneTable = everyTable
      .replace("DECLARE", "DECLARE\n  target constant regclass := 'public.t'::regclass;")
      .replace("FROM pg_policy pol", "FROM pg_policy pol WHERE pol.polrelid = target");
    expect(rules(rolling(oneTable))).toEqual([]);
    expect(
      rules(
        rolling(
          "DO $$ BEGIN EXECUTE 'ALTER POLICY p ON t USING (true)'; EXECUTE 'DROP POLICY q ON u'; END $$;",
        ),
      ),
    ).toEqual(["multi-table-policy"]);
    expect(
      rules(
        rolling(
          "DO $$ BEGIN EXECUTE 'ALTER POLICY p ON t USING (true)'; EXECUTE 'DROP POLICY q ON t'; END $$;",
        ),
      ),
    ).toEqual([]);
    expect(rules(maintenance(everyTable))).toEqual([]);
    expect(analyzeMigrationOnlineSafety("1609_test.sql", rolling(everyTable))).toEqual([]);
  });
  test("policy changes may span several policies of one existing table or new tables", () => {
    expect(
      rules(
        rolling(
          'ALTER POLICY p ON t USING (true); DROP POLICY IF EXISTS q ON public.t; CREATE POLICY "r" ON "t" USING (true);',
        ),
      ),
    ).toEqual([]);
    expect(
      rules(
        rolling(
          "CREATE TABLE n(id int); CREATE POLICY p ON n USING (true); ALTER POLICY q ON t USING (true);",
        ),
      ),
    ).toEqual([]);
    expect(
      rules(rolling("DO $$ BEGIN ALTER POLICY p ON t USING (true); DROP POLICY q ON u; END $$;")),
    ).toEqual(["multi-table-policy"]);
    expect(
      rules(maintenance("ALTER POLICY p ON t USING (true); ALTER POLICY p ON u USING (true);")),
    ).toEqual([]);
    expect(
      analyzeMigrationOnlineSafety(
        "1609_test.sql",
        rolling("ALTER POLICY p ON t USING (true); ALTER POLICY p ON u USING (true);"),
      ).map((f) => f.rule),
    ).toEqual([]);
  });
  test("foreign keys and CHECK require NOT VALID on their own action", () => {
    expect(rules(rolling("ALTER TABLE t ADD CHECK (NOT valid);"))).toEqual([
      "constraint-validation",
    ]);
    expect(rules(rolling("ALTER TABLE t ADD CHECK(x>0);"))).toEqual(["constraint-validation"]);
    expect(rules(rolling("ALTER TABLE t ADD COLUMN x int REFERENCES parent(id);"))).toEqual([
      "constraint-validation",
    ]);
    expect(
      rules(
        rolling(
          "ALTER TABLE t ADD CHECK(x>0) NOT VALID, ADD CONSTRAINT fk FOREIGN KEY(x) REFERENCES parent(id) NOT VALID;",
        ),
      ),
    ).toEqual([]);
    expect(rules(rolling("ALTER TABLE t ADD CHECK(x>0) NOT VALID, ADD CHECK(y>0);"))).toEqual([
      "constraint-validation",
    ]);
    expect(rules(rolling("ALTER TABLE t ADD CHECK(x>0) /* NOT VALID */;"))).toEqual([
      "constraint-validation",
    ]);
  });
  test("validation must not inherit a strong lock from the same file", () => {
    for (const add of [
      "ADD CONSTRAINT c CHECK(x>0) NOT VALID",
      "ADD CONSTRAINT c FOREIGN KEY(x) REFERENCES parent(id) NOT VALID",
      "ADD COLUMN extra text",
    ]) {
      expect(rules(rolling(`ALTER TABLE t ${add}; ALTER TABLE t VALIDATE CONSTRAINT c;`))).toEqual([
        "constraint-validation",
      ]);
      expect(rules(rolling(`ALTER TABLE t ${add}, VALIDATE CONSTRAINT c;`))).toEqual([
        "constraint-validation",
      ]);
    }
    expect(rules(rolling("ALTER TABLE t VALIDATE CONSTRAINT c;"))).toEqual([]);
    expect(
      analyzeMigrationOnlineSafetyDirectory(
        ledger(
          rolling("ALTER TABLE t ADD CONSTRAINT c CHECK(x>0) NOT VALID;"),
          rolling("ALTER TABLE t VALIDATE CONSTRAINT c;"),
        ),
      ),
    ).toEqual([]);
    expect(
      rules(
        rolling(
          "CREATE TABLE t(x int); ALTER TABLE t ADD CONSTRAINT c CHECK(x>0) NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT c;",
        ),
      ),
    ).toEqual([]);
    expect(
      rules(
        rolling(
          "ALTER TABLE t ADD CONSTRAINT c CHECK(x>0) NOT VALID; ALTER TABLE t VALIDATE CONSTRAINT c;",
          `-- online-safety-exception: constraint-validation: ${reason}`,
        ),
      ),
    ).toEqual([]);
  });
  test("command boundaries exclude FK actions, trigger events, privileges and identifiers", () => {
    expect(
      rules(
        rolling(
          "ALTER TABLE t ADD CONSTRAINT fk FOREIGN KEY(x) REFERENCES parent(id) ON UPDATE NO ACTION ON DELETE SET NULL NOT VALID;",
        ),
      ),
    ).toEqual([]);
    expect(
      rules(
        rolling(
          "CREATE TABLE t (id uuid PRIMARY KEY, cluster text, a uuid REFERENCES p(id) ON UPDATE NO ACTION, b uuid REFERENCES q(id) ON DELETE SET NULL);",
        ),
      ),
    ).toEqual([]);
    expect(
      rules(
        rolling(
          "CREATE TRIGGER prevent_truncate BEFORE TRUNCATE ON t EXECUTE FUNCTION prevent(); GRANT UPDATE, DELETE, TRUNCATE ON t TO role; REVOKE TRUNCATE ON t FROM role; ALTER TABLE t SET WITHOUT CLUSTER;",
        ),
      ),
    ).toEqual([]);
    expect(
      rules(rolling("DO $$ BEGIN IF true THEN UPDATE t SET x=1; ELSE TRUNCATE t; END IF; END $$;")),
    ).toEqual(["unbatched-data", "unannotated-contract"]);
    expect(
      rules(
        rolling(
          "WITH removed AS (DELETE FROM t RETURNING id) INSERT INTO log SELECT id FROM removed;",
        ),
      ),
    ).toContain("unbatched-data");
  });
  test("serial, identity, logging and optional LOCK syntax are covered", () => {
    for (const definition of [
      "smallserial",
      "serial",
      "bigserial",
      "serial2",
      "serial4",
      "serial8",
      "bigint GENERATED ALWAYS AS IDENTITY",
      "bigint GENERATED BY DEFAULT AS IDENTITY",
    ]) {
      expect(
        rules(rolling(`ALTER TABLE t ADD COLUMN IF NOT EXISTS sequence ${definition};`)),
      ).toEqual(["table-rewrite"]);
      expect(
        rules(rolling(`CREATE TABLE t(id int); ALTER TABLE t ADD sequence ${definition};`)),
      ).toEqual([]);
    }
    expect(rules(rolling("ALTER TABLE t ADD CONSTRAINT serial CHECK(x>0) NOT VALID;"))).toEqual([]);
    expect(rules(rolling("ALTER TABLE t ADD token uuid DEFAULT uuid_generate_v1mc();"))).toEqual([
      "table-rewrite",
    ]);
    expect(rules(rolling("ALTER TABLE t SET LOGGED; ALTER TABLE t SET UNLOGGED;"))).toEqual([
      "table-rewrite",
      "table-rewrite",
    ]);
    expect(rules(rolling("LOCK t IN ACCESS EXCLUSIVE MODE; LOCK ONLY t;"))).toEqual([
      "explicit-lock",
      "explicit-lock",
    ]);
  });
  for (const sql of [
    "ALTER TABLE t ALTER COLUMN x TYPE text;",
    "ALTER TABLE t ALTER x SET DATA TYPE text;",
    "ALTER TABLE t ALTER x SET NOT NULL;",
    "ALTER TABLE t ADD PRIMARY KEY(id);",
    "ALTER TABLE t ADD UNIQUE(id);",
    "ALTER TABLE t SET TABLESPACE fast;",
    "ALTER TABLE t SET ACCESS METHOD heap;",
    "ALTER TABLE t ADD COLUMN x int GENERATED ALWAYS AS (y+1) STORED;",
    "CLUSTER t USING idx;",
    "VACUUM FULL t;",
    "VACUUM (ANALYZE, FULL) t;",
  ])
    test(`table rewrite: ${sql}`, () =>
      expect(rules(rolling(sql, contract))).toContain("table-rewrite"));
  test("default policy catches listed functions, not constants or SET DEFAULT", () => {
    expect(rules(rolling('ALTER TABLE t ADD COLUMN x uuid DEFAULT "gen_random_uuid"();'))).toEqual([
      "table-rewrite",
    ]);
    expect(rules(rolling("ALTER TABLE t ALTER COLUMN x SET DEFAULT type();"))).toEqual([]);
    for (const fn of [
      "now",
      "random",
      "gen_random_uuid",
      "nextval",
      "clock_timestamp",
      "uuid_generate_v4",
    ]) {
      expect(rules(rolling(`ALTER TABLE t ADD COLUMN x text DEFAULT pg_catalog.${fn}();`))).toEqual(
        ["table-rewrite"],
      );
    }
    expect(
      rules(
        rolling(
          "ALTER TABLE t ADD COLUMN x text DEFAULT 'now()', ADD COLUMN y int DEFAULT 0; ALTER TABLE t ALTER x SET DEFAULT now();",
        ),
      ),
    ).toEqual([]);
    expect(
      rules(
        rolling(
          'ALTER TABLE t ALTER COLUMN "type" SET DEFAULT 0; ALTER TABLE t CLUSTER ON idx; VACUUM ANALYZE t;',
        ),
      ),
    ).toEqual([]);
  });
  test("unique constraint can attach only an earlier concurrent unique index on that table", () => {
    for (const [index, expected] of [
      ["CREATE UNIQUE INDEX CONCURRENTLY idx ON t(id);", []],
      ["CREATE UNIQUE INDEX idx ON t(id);", ["table-rewrite"]],
      ["CREATE INDEX CONCURRENTLY idx ON t(id);", ["table-rewrite"]],
      ["CREATE UNIQUE INDEX CONCURRENTLY idx ON other(id);", ["table-rewrite"]],
      ["CREATE UNIQUE INDEX CONCURRENTLY idx ON t(id) WHERE active;", ["table-rewrite"]],
    ] as const) {
      const dir = ledger(
        rolling(index),
        rolling("ALTER TABLE t ADD CONSTRAINT u UNIQUE USING INDEX idx;"),
      );
      expect(
        analyzeMigrationOnlineSafetyDirectory(dir)
          .filter((f) => f.file.startsWith("5001"))
          .map((f) => f.rule),
      ).toEqual([...expected]);
    }
    expect(
      rules(
        rolling(
          "CREATE UNIQUE INDEX CONCURRENTLY idx ON t(id); ALTER TABLE t ADD UNIQUE USING INDEX idx;",
        ),
      ),
    ).toContain("table-rewrite");
  });
  test("data writes need a real batch directive, not a random WHERE or LIMIT", () => {
    for (const sql of [
      "UPDATE t SET x=1 WHERE done=false;",
      "DELETE FROM ONLY t WHERE id > 0;",
      "WITH b AS (SELECT id FROM t LIMIT 50) UPDATE t SET x=1 FROM b WHERE t.id=b.id RETURNING t.id;",
    ])
      expect(rules(rolling(sql))).toContain("unbatched-data");
    expect(rules(rolling(boundedBatch, batch))).toEqual([]);
    expect(rules(rolling(boundedBatch, `-- explanation\n${batch}`))).toEqual(["unbatched-data"]);
    expect(rules(rolling("UPDATE t SET x=1;", batch))).toEqual(["unbatched-data"]);
    expect(rules(rolling(boundedBatch, "-- opengeni:post-release"))).toEqual(["unbatched-data"]);
    expect(rules(rolling("SELECT 1;", "-- opengeni:pre-release"))).toEqual([]);
  });
  test("known single-row config writes pass; OR, NOT and partial composite keys do not", () => {
    const schema = rolling(
      "CREATE TABLE config (key text PRIMARY KEY, value text); CREATE TABLE multi (a int, b int, PRIMARY KEY(a,b));",
    );
    for (const sql of [
      "UPDATE config SET value='yes' WHERE key='flag';",
      "DELETE FROM config AS c WHERE c.key='flag';",
      "UPDATE multi SET a=1 WHERE a=2 AND b=3;",
    ]) {
      expect(analyzeMigrationOnlineSafetyDirectory(ledger(schema, rolling(sql)))).toEqual([]);
      expect(analyzeMigrationOnlineSafetyDirectory(ledger(schema, maintenance(sql)))).toEqual([]);
    }
    for (const sql of [
      "UPDATE config SET value='yes' WHERE key='flag' OR value='no';",
      "DELETE FROM config WHERE NOT key='flag';",
      "UPDATE multi SET a=1 WHERE a=2;",
      "UPDATE config SET value='yes' WHERE key=lower('flag');",
    ]) {
      expect(
        analyzeMigrationOnlineSafetyDirectory(ledger(schema, rolling(sql))).map((f) => f.rule),
      ).toEqual(["unbatched-data"]);
    }
  });
  test("INSERT SELECT distinguishes new tables, constant CTEs, catalogs and real sources", () => {
    expect(rules(rolling("INSERT INTO t SELECT * FROM old_table;"))).toEqual(["unbatched-data"]);
    expect(
      rules(rolling("WITH rows AS (SELECT * FROM old_table) INSERT INTO t SELECT * FROM rows;")),
    ).toEqual(["unbatched-data"]);
    expect(rules(rolling("WITH rows AS (SELECT 1) INSERT INTO t SELECT * FROM rows;"))).toEqual([]);
    expect(
      rules(
        rolling(
          "CREATE TEMP TABLE stage (id int); INSERT INTO t SELECT * FROM stage; INSERT INTO t SELECT 1; INSERT INTO t VALUES (1);",
        ),
      ),
    ).toEqual([]);
    expect(rules(rolling("INSERT INTO t SELECT oid FROM pg_catalog.pg_class;"))).toEqual([]);
  });
  for (const sql of [
    "DROP TABLE IF EXISTS t;",
    "ALTER TABLE IF EXISTS ONLY t DROP COLUMN IF EXISTS x;",
    "ALTER TABLE t DROP x;",
    "ALTER TABLE t RENAME COLUMN x TO y;",
    "ALTER TABLE t RENAME TO renamed;",
    "TRUNCATE TABLE t;",
    "TRUNCATE t, other;",
  ]) {
    test(`contract annotation: ${sql}`, () => {
      expect(rules(rolling(sql))).toEqual(["unannotated-contract"]);
      expect(rules(rolling(sql, contract))).toEqual([]);
      expect(rules(maintenance(sql))).toEqual([]);
      expect(rules(rolling(sql, "-- contract-step: TODO name the previous release here"))).toEqual([
        "unannotated-contract",
      ]);
    });
  }
  test("non-contract DDL, routine bodies, quoted SQL and comments are not executed", () => {
    expect(
      rules(
        rolling(`
      -- UPDATE t SET x=1; LOCK TABLE t;
      /* outer /* nested */ UPDATE t SET x=1; */
      SELECT 'DELETE FROM t;', $$CREATE INDEX idx ON t(id);$$;
      CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$BEGIN UPDATE t SET x=1; END$$;
      CREATE FUNCTION g() RETURNS text LANGUAGE sql AS 'SELECT ''DELETE FROM t''';
      ALTER TABLE t DROP CONSTRAINT c;
      ALTER TABLE t RENAME CONSTRAINT c TO d;
      DROP INDEX idx;
    `),
      ),
    ).toEqual([]);
    expect(
      rules(rolling('CREATE TABLE "x--y" ("id" int); CREATE INDEX "x;z" ON "x--y"(id);')),
    ).toEqual([]);
  });
  test("static SQL inside DO is inspected, dynamic strings and routine definitions are not", () => {
    expect(
      rules(rolling("DO $$ BEGIN UPDATE t SET x=1; CREATE INDEX idx ON t(id); END $$;")),
    ).toEqual(["unbatched-data", "nonconcurrent-index"]);
    expect(
      rules(
        rolling("DO $$ BEGIN EXECUTE 'UPDATE t SET x=1'; EXECUTE $q$DELETE FROM t$q$; END $$;"),
      ),
    ).toEqual([]);
    expect(
      rules(rolling("DO $$ BEGIN CREATE TABLE t(id int); END $$; CREATE INDEX idx ON t(id);")),
    ).toEqual(["nonconcurrent-index"]);
  });
  test("dollar strings and temporary schemas cannot hide adjacent operations", () => {
    expect(rules(rolling("SELECT $$-- this is data $$; UPDATE t SET x=1;"))).toEqual([
      "unbatched-data",
    ]);
    expect(rules(rolling('DO $$ BEGIN UPDATE "x--y" SET x=1; END $$;'))).toEqual([
      "unbatched-data",
    ]);
    expect(
      rules(
        rolling(
          "CREATE TEMP TABLE t(id int); UPDATE pg_temp.t SET id=1; UPDATE t SET id=1; UPDATE public.t SET id=1;",
        ),
      ),
    ).toEqual(["unbatched-data"]);
    const dir = ledger(
      rolling("CREATE TABLE config (key text PRIMARY KEY, value text)"),
      rolling("UPDATE config SET value='ok' WHERE key='flag';"),
    );
    expect(analyzeMigrationOnlineSafetyDirectory(dir)).toEqual([]);
  });
  test("index proof tracks schemas and invalidation", () => {
    const index = rolling("CREATE UNIQUE INDEX CONCURRENTLY idx ON app.t(id);");
    expect(
      analyzeMigrationOnlineSafetyDirectory(
        ledger(index, rolling("ALTER TABLE app.t ADD UNIQUE USING INDEX idx;")),
      ),
    ).toEqual([]);
    expect(
      analyzeMigrationOnlineSafetyDirectory(
        ledger(index, rolling("ALTER TABLE app.t ADD PRIMARY KEY USING INDEX idx;")),
      ).map((f) => f.rule),
    ).toEqual(["table-rewrite"]);
    expect(
      analyzeMigrationOnlineSafetyDirectory(
        ledger(index, rolling("DROP INDEX app.idx; ALTER TABLE app.t ADD UNIQUE USING INDEX idx;")),
      ).map((f) => f.rule),
    ).toEqual(["table-rewrite"]);
  });
  test("baseline ordinals are excluded without touching migration bytes", () => {
    expect(ONLINE_SAFETY_FROM_ORDINAL).toBe(978);
    expect(
      analyzeMigrationOnlineSafety("0977_baseline_01.sql", violations["nonconcurrent-index"]),
    ).toEqual([]);
    expect(
      analyzeMigrationOnlineSafety("0978_new.sql", violations["nonconcurrent-index"]),
    ).toHaveLength(1);
    expect(analyzeMigrationOnlineSafety("README.md", violations["nonconcurrent-index"])).toEqual(
      [],
    );
    // Replaying the whole history takes about 4 s on 4 vCPUs.
    expect(analyzeMigrationOnlineSafetyDirectory(MIGRATIONS_DIR)).toEqual([]);
  }, 30_000);
});

describe("hot-table lock rules", () => {
  const shipped1890 = "1890_session_opening_search.sql";
  const hot = (file: string, sql: string) =>
    analyzeMigrationOnlineSafety(file, sql)
      .map((f) => f.rule)
      .filter((rule) => rule.startsWith("hot-table-"));
  const hotRules = (sql: string) => hot("5000_test.sql", sql);

  test("the shipped 1890 upgrade is flagged unless the runner locks sessions first", () => {
    const sql = readFileSync(join(MIGRATIONS_DIR, shipped1890), "utf8");
    const flagged = analyzeMigrationOnlineSafety("5000_session_opening_search.sql", sql).filter(
      (f) => f.rule === "hot-table-lock-upgrade",
    );
    expect(flagged).toHaveLength(1);
    expect(flagged[0]!.detail).toContain(
      "CREATE POLICY waits for ACCESS EXCLUSIVE on sessions while this file already holds SHARE ROW EXCLUSIVE on it",
    );
    expect(hot(shipped1890, sql)).toEqual([]);
  });

  test("the shipped 1941 upgrade is flagged unless the runner locks session_turns first", () => {
    const file = "1941_session_turn_live_subscription_authority.sql";
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    const [flagged] = analyzeMigrationOnlineSafety("5000_authority.sql", sql).filter(
      (f) => f.rule === "hot-table-lock-upgrade",
    );
    expect(flagged?.detail).toContain(
      "ALTER TABLE waits for ACCESS EXCLUSIVE on session_turns while this file already holds SHARE ROW EXCLUSIVE on it",
    );
    expect(hot(file, sql)).toEqual([]);
  });

  test("DROP … IF EXISTS of an object nothing created does not count as holding its lock", () => {
    const trigger =
      "CREATE TRIGGER tr BEFORE INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION f();";
    const alter = "ALTER TABLE sessions ADD COLUMN x int;";
    // A missing object is skipped without a lock on the table.
    for (const drop of [
      "DROP TRIGGER IF EXISTS tr ON sessions;",
      "DROP POLICY IF EXISTS p ON sessions;",
    ])
      expect(hotRules(`${drop}\n${trigger}\n${alter}`)).toEqual(["hot-table-lock-upgrade"]);
    // Without IF EXISTS the drop holds ACCESS EXCLUSIVE, or the file fails.
    expect(hotRules(`DROP TRIGGER tr ON sessions;\n${trigger}\n${alter}`)).toEqual([]);
    // Replacing a trigger alone, and strongest-first files, stay accepted.
    expect(hotRules(`DROP TRIGGER IF EXISTS tr ON sessions;\n${trigger}`)).toEqual([]);
    expect(hotRules(`${alter}\nDROP TRIGGER IF EXISTS tr ON sessions;\n${trigger}`)).toEqual([]);
    // An object an earlier file created exists, so its drop takes the lock; once
    // dropped, it no longer does.
    const directory = mkdtempSync(join(tmpdir(), "online-safety-if-exists-"));
    try {
      const replace = `DROP TRIGGER IF EXISTS tr ON sessions;\n${trigger}\n${alter}`;
      writeFileSync(join(directory, "5000_create.sql"), trigger);
      writeFileSync(join(directory, "5001_replace.sql"), replace);
      writeFileSync(join(directory, "5002_drop.sql"), "DROP TRIGGER tr ON sessions;");
      writeFileSync(join(directory, "5003_again.sql"), replace);
      expect(
        analyzeMigrationOnlineSafetyDirectory(directory).map(({ file, rule }) => [file, rule]),
      ).toEqual([["5003_again.sql", "hot-table-lock-upgrade"]]);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
    // Neither does one that was renamed, went with its table, or whose creation
    // may not have run.
    for (const before of [
      `${trigger}\nALTER TRIGGER tr ON sessions RENAME TO other;`,
      `${trigger}\nDROP TABLE sessions;`,
      `${trigger}\nALTER TABLE sessions RENAME TO previous;\nCREATE TABLE sessions (id uuid);`,
      `${trigger.replace("ON sessions", "ON next")}
       DO $$ BEGIN IF x THEN ALTER TABLE next RENAME TO sessions; END IF; END $$;`,
      `DO $$ BEGIN IF x THEN EXECUTE '${trigger}'; END IF; END $$;`,
      `DO $$ BEGIN IF x THEN ${trigger} END IF; END $$;`,
    ]) {
      const gone = mkdtempSync(join(tmpdir(), "online-safety-gone-"));
      try {
        writeFileSync(join(gone, "5000_before.sql"), before);
        writeFileSync(
          join(gone, "5001_replace.sql"),
          `DROP TRIGGER IF EXISTS tr ON sessions;\n${trigger}\n${alter}`,
        );
        expect(
          analyzeMigrationOnlineSafetyDirectory(gone)
            .filter(({ file }) => file === "5001_replace.sql")
            .map(({ rule }) => rule),
        ).toEqual(["hot-table-lock-upgrade"]);
      } finally {
        rmSync(gone, { recursive: true, force: true });
      }
    }
    // When the object exists, the drop still waits for the stronger lock.
    expect(hotRules(`${trigger}\nDROP TRIGGER IF EXISTS old ON sessions;`)).toEqual([
      "hot-table-lock-upgrade",
    ]);
  });

  test("every lock-first entry is a shipped file that needs it, on hot tables", () => {
    for (const [file, tables] of Object.entries(LOCK_FIRST_MIGRATIONS)) {
      expect(existsSync(join(MIGRATIONS_DIR, file))).toBe(true);
      expect(Number(file.slice(0, 4))).toBeGreaterThanOrEqual(HOT_TABLE_LOCKS_FROM_ORDINAL);
      expect(tables.length).toBeGreaterThan(0);
      for (const table of tables) expect(HOT_TABLES.has(table)).toBe(true);
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      expect(hot(`9${file.slice(1)}`, sql)).toContain("hot-table-lock-upgrade");
    }
    // 1890's trigger writes it on every session insert and title change.
    expect(HOT_TABLES.has("session_opening_search")).toBe(true);
  });

  test("upgrades follow writer-blocking locks on the same existing hot table", () => {
    const policy = "CREATE POLICY p ON sessions USING (true);";
    // Strongest first, or nothing writer-blocking before it.
    expect(hotRules(`${policy}\nCREATE TABLE c (id uuid REFERENCES sessions(id));`)).toEqual([]);
    expect(
      hotRules(`SELECT 1 FROM sessions;\nINSERT INTO sessions DEFAULT VALUES;\n${policy}`),
    ).toEqual([]);
    expect(hotRules(`ALTER TABLE sessions VALIDATE CONSTRAINT c;\n${policy}`)).toEqual([]);
    // Row locks from UPDATE or DELETE block writers of those rows.
    expect(hotRules(`UPDATE sessions SET title = 'x' WHERE id = '1';\n${policy}`)).toEqual([
      "hot-table-lock-upgrade",
    ]);
    expect(
      hotRules(`CREATE INDEX i ON sessions (id);\nALTER TABLE sessions ADD COLUMN x int;`),
    ).toEqual(["hot-table-lock-upgrade"]);
    expect(
      hotRules(
        "CREATE TRIGGER tr AFTER INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION f();\nDROP TRIGGER old ON sessions;",
      ),
    ).toEqual(["hot-table-lock-upgrade"]);
    expect(
      hotRules(
        "ALTER TABLE c ADD CONSTRAINT fk FOREIGN KEY (s) REFERENCES public.sessions(id) NOT VALID;\nLOCK TABLE sessions;",
      ),
    ).toContain("hot-table-lock-upgrade");
    // Other tables, new tables, other schemas and maintenance files are out of scope.
    expect(
      hotRules(
        "CREATE TABLE c (id uuid REFERENCES projects(id));\nCREATE POLICY p ON projects USING (true);",
      ),
    ).toEqual([]);
    expect(
      hotRules(
        "CREATE TABLE sessions (id uuid);\nCREATE TABLE c (id uuid REFERENCES sessions(id));\nCREATE POLICY p ON sessions USING (true);",
      ),
    ).toEqual([]);
    expect(
      hotRules(
        "CREATE TABLE c (id uuid REFERENCES app.sessions(id));\nCREATE POLICY p ON app.sessions USING (true);",
      ),
    ).toEqual([]);
    expect(
      hot(
        "5000_test.sql",
        maintenance(
          "CREATE TABLE c (id uuid REFERENCES sessions(id));\nCREATE POLICY p ON sessions USING (true);",
        ),
      ),
    ).toEqual([]);
    // Files before 1890 are frozen by the immutability check and not rewritten.
    expect(
      hot(
        "1889_test.sql",
        "CREATE TABLE c (id uuid REFERENCES sessions(id));\nCREATE POLICY p ON sessions USING (true);",
      ),
    ).toEqual([]);
  });

  test("dynamic SQL in DO blocks resolves its constant table", () => {
    const dynamic = `CREATE TABLE c (id uuid REFERENCES sessions(id));
DO $$
DECLARE
  target constant regclass := 'sessions'::regclass;
BEGIN
  EXECUTE format('CREATE POLICY p ON %s USING (true)', target);
END
$$;`;
    expect(hotRules(dynamic)).toEqual(["hot-table-lock-upgrade"]);
    expect(hotRules(dynamic.replace("REFERENCES sessions", "REFERENCES projects"))).toEqual([]);
    // Dollar-quoted dynamic SQL with a target the guard cannot resolve may
    // lock any table, including the held one.
    const dollar = `CREATE TABLE c (id uuid REFERENCES sessions(id));
DO $$
BEGIN
  EXECUTE format($q$CREATE POLICY p ON %I USING (true)$q$, 'sessions');
END
$$;`;
    expect(hotRules(dollar)).toEqual(["hot-table-lock-upgrade"]);
    expect(hotRules(dollar.replace("REFERENCES sessions", "REFERENCES projects"))).toEqual([]);
    // Dynamic SQL runs where its string appears, between static statements.
    const trigger =
      "EXECUTE 'CREATE TRIGGER t AFTER INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION f()';";
    const staticPolicy = "CREATE POLICY p ON sessions USING (true);";
    expect(hotRules(`DO $$ BEGIN ${trigger} ${staticPolicy} END $$;`)).toEqual([
      "hot-table-lock-upgrade",
    ]);
    expect(hotRules(`DO $$ BEGIN ${staticPolicy} ${trigger} END $$;`)).toEqual([]);
    // SQL kept in a variable may run after anything in the block.
    for (const assign of [
      "q text := 'CREATE POLICY p ON sessions USING (true)';",
      "q text := format($f$CREATE POLICY p ON %I USING (true)$f$, 'sessions');",
    ])
      expect(
        hotRules(
          `DO $$ DECLARE ${assign} BEGIN CREATE TRIGGER t AFTER INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION f(); EXECUTE q; END $$;`,
        ),
      ).toEqual(["hot-table-lock-upgrade"]);
    // …and before anything after it.
    expect(
      hotRules(
        "DO $$ DECLARE q text := 'CREATE TRIGGER t AFTER INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION f()'; BEGIN EXECUTE q; CREATE POLICY p ON sessions USING (true); END $$;",
      ),
    ).toEqual(["hot-table-lock-upgrade"]);
    expect(
      hotRules(
        "DO $$ DECLARE q text := 'CREATE POLICY p ON sessions USING (true)'; BEGIN EXECUTE q; CREATE POLICY p2 ON projects USING (true); END $$;",
      ),
    ).toEqual([]);
    // A held statement whose target is unresolved may be on the same table.
    expect(
      hotRules(
        "DO $$ DECLARE q text := format('CREATE TRIGGER t AFTER INSERT ON %I FOR EACH ROW EXECUTE FUNCTION f()', 'sessions'); BEGIN CREATE POLICY p ON sessions USING (true); EXECUTE q; END $$;",
      ),
    ).toEqual(["hot-table-lock-upgrade"]);
    expect(
      hotRules(
        `DO $$ BEGIN EXECUTE pg_catalog.format('CREATE POLICY p ON %I USING (true)', 'sessions'); ${trigger} END $$;`,
      ),
    ).toEqual([]);
  });

  test("drops reach the tables their foreign keys and indexes lock", () => {
    const fk =
      "CREATE TABLE c (id uuid, sid uuid REFERENCES sessions(id), CONSTRAINT c_fk FOREIGN KEY (id) REFERENCES sessions(id));";
    for (const drop of [
      "ALTER TABLE c DROP CONSTRAINT c_fk;",
      "ALTER TABLE c DROP CONSTRAINT IF EXISTS c_sid_fkey;",
      "ALTER TABLE c DROP COLUMN sid;",
      "ALTER TABLE c DROP id;",
      "DROP TABLE c;",
      "DROP INDEX unknown_idx;",
    ]) {
      expect(hotRules(`${fk}\n${drop}`)).toEqual(["hot-table-lock-upgrade"]);
      // Nothing held on a hot table: nothing to deadlock with.
      expect(hotRules(`CREATE TABLE c (id uuid, sid uuid);\n${drop}`)).toEqual([]);
    }
    // Dropping a CHECK, or a foreign key to another table, locks no hot table.
    expect(hotRules(`${fk}\nALTER TABLE c DROP CONSTRAINT c_shape_check;`)).toEqual([]);
    expect(
      hotRules(
        `${fk}\nALTER TABLE d ADD CONSTRAINT d_fk FOREIGN KEY (p) REFERENCES projects(id) NOT VALID;\nALTER TABLE d DROP CONSTRAINT d_fk;`,
      ),
    ).toEqual([]);
    // Foreign keys and indexes from earlier files are replayed.
    expect(
      analyzeMigrationOnlineSafetyDirectory(
        ledger(
          rolling(
            "ALTER TABLE c ADD CONSTRAINT c_ws_fk FOREIGN KEY (w) REFERENCES workspaces(id) NOT VALID;\nCREATE INDEX CONCURRENTLY sessions_old_idx ON sessions (id);",
            "-- opengeni:concurrent-index lock-timeout=5s",
          ),
          rolling(
            "CREATE TRIGGER t AFTER INSERT ON workspaces FOR EACH ROW EXECUTE FUNCTION f();\nALTER TABLE c DROP CONSTRAINT c_ws_fk;",
          ),
          rolling(
            "CREATE TRIGGER t AFTER INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION f();\nDROP INDEX sessions_old_idx;",
          ),
          rolling(
            "CREATE TRIGGER t AFTER INSERT ON workspaces FOR EACH ROW EXECUTE FUNCTION f();\nDROP INDEX projects_idx;",
          ),
        ),
      )
        .filter((f) => f.rule.startsWith("hot-table-"))
        .map((f) => `${f.file}:${f.statement}`),
    ).toEqual(["5001_test.sql:2", "5002_test.sql:2", "5003_test.sql:2"]);
    expect(
      hotRules(`${fk}\nCREATE RULE r AS ON INSERT TO sessions DO ALSO NOTIFY sessions;`),
    ).toEqual(["hot-table-lock-upgrade"]);
    expect(hotRules(`${fk}\nALTER TRIGGER t ON sessions RENAME TO t2;`)).toEqual([
      "hot-table-lock-upgrade",
    ]);
    expect(hotRules(`ALTER TRIGGER t ON sessions RENAME TO t2;\n${fk}`)).toEqual([]);
    // A known index on another table locks only that table.
    expect(
      hotRules(`CREATE INDEX projects_key ON projects (id);\n${fk}\nDROP INDEX projects_key;`),
    ).toEqual([]);
    // Trigger drops are covered by the table they name.
    expect(hotRules(`${fk}\nALTER TABLE projects DROP TRIGGER IF EXISTS t;`)).toEqual([]);
    // An unknown foreign key may reference the held table.
    expect(
      hotRules(
        "CREATE TRIGGER t AFTER INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION f();\nALTER TABLE d DROP CONSTRAINT IF EXISTS d_session_id_fkey;",
      ),
    ).toEqual(["hot-table-lock-upgrade"]);
  });

  test("the foreign key replay follows long names, DO blocks and renames", () => {
    const trigger =
      "CREATE TRIGGER t AFTER INSERT ON workspaces FOR EACH ROW EXECUTE FUNCTION f();";
    const replayed = (...files: string[]) =>
      analyzeMigrationOnlineSafetyDirectory(ledger(...files.map((sql) => rolling(sql))))
        .filter((f) => f.rule.startsWith("hot-table-"))
        .map((f) => `${f.file}:${f.statement}`);
    // PostgreSQL truncates generated names to 63 bytes (as in 1594).
    expect(
      replayed(
        "ALTER TABLE additional_organization_creation_receipts ADD COLUMN shared_workspace_id uuid REFERENCES workspaces(id);",
        `${trigger}\nALTER TABLE additional_organization_creation_receipts DROP CONSTRAINT additional_organization_creation_recei_shared_workspace_id_fkey;`,
      ),
    ).toEqual(["5001_test.sql:2"]);
    // Added in a DO block, then dropped by name (no _fkey suffix to go on).
    expect(
      replayed(
        "DO $$ BEGIN IF NOT EXISTS (SELECT 1) THEN ALTER TABLE c ADD CONSTRAINT c_ws FOREIGN KEY (w) REFERENCES workspaces(id) NOT VALID; END IF; END $$;",
        `${trigger}\nALTER TABLE c DROP CONSTRAINT c_ws;`,
      ),
    ).toEqual(["5001_test.sql:2"]);
    expect(
      replayed(
        "DO $$ BEGIN EXECUTE 'ALTER TABLE c ADD CONSTRAINT c_ws FOREIGN KEY (w) REFERENCES workspaces(id) NOT VALID'; END $$;",
        `${trigger}\nALTER TABLE c DROP CONSTRAINT c_ws;`,
      ),
    ).toEqual(["5001_test.sql:2"]);
    // The foreign keys move with a renamed table.
    expect(
      replayed(
        "ALTER TABLE c ADD CONSTRAINT c_ws FOREIGN KEY (w) REFERENCES workspaces(id) NOT VALID;\nALTER TABLE c RENAME TO d;",
        `${trigger}\nALTER TABLE d DROP CONSTRAINT c_ws;`,
      ),
    ).toEqual(["5001_test.sql:2"]);
    // …and their columns with a renamed column.
    expect(
      replayed(
        "ALTER TABLE c ADD CONSTRAINT c_ws FOREIGN KEY (w) REFERENCES workspaces(id) NOT VALID;\nALTER TABLE c RENAME COLUMN w TO w2;",
        `${trigger}\nALTER TABLE c DROP COLUMN w2;`,
      ),
    ).toEqual(["5001_test.sql:2"]);
  });

  test("row locks deadlock with a later SHARE lock on the same table", () => {
    const index = "CREATE INDEX i ON sessions (id);";
    for (const rows of [
      "UPDATE sessions SET title = 'x' WHERE id = '1';",
      "DELETE FROM sessions WHERE id = '1';",
      "INSERT INTO sessions (id) VALUES ('1') ON CONFLICT (id) DO UPDATE SET title = 'x';",
      "SELECT id FROM sessions WHERE id = '1' FOR UPDATE;",
      "SELECT s.id FROM workspaces w JOIN sessions s ON s.workspace_id = w.id FOR NO KEY UPDATE;",
    ])
      expect(hotRules(`${rows}\n${index}`)).toEqual(["hot-table-lock-upgrade"]);
    for (const rows of [
      "INSERT INTO sessions (id) VALUES ('1');",
      "INSERT INTO sessions (id) VALUES ('1') ON CONFLICT DO NOTHING;",
      "SELECT id FROM sessions WHERE id = '1';",
    ])
      expect(hotRules(`${rows}\n${index}`)).toEqual([]);
    // Once SHARE is held, no writer holds the table, so row changes cannot
    // close a cycle with a later SHARE ROW EXCLUSIVE.
    expect(
      hotRules(
        `${index}\nUPDATE sessions SET title = 'x' WHERE id = '1';\nCREATE TRIGGER t AFTER INSERT ON sessions FOR EACH ROW EXECUTE FUNCTION f();`,
      ),
    ).toEqual([]);
  });

  test("lock_timeout on hot tables stays within the bound", () => {
    const policy = "CREATE POLICY p ON sessions USING (true);";
    for (const ok of [
      "SET LOCAL lock_timeout = '5s';",
      "SET LOCAL lock_timeout TO '300ms';",
      "SET LOCAL lock_timeout = 4000;",
      "SELECT pg_catalog.set_config('lock_timeout', '1s', true);",
    ])
      expect(hotRules(`${ok}\n${policy}`)).toEqual([]);
    for (const long of [
      "SET LOCAL lock_timeout = '6s';",
      "SET lock_timeout = 0;",
      "SET LOCAL lock_timeout TO DEFAULT;",
      "RESET lock_timeout;",
      "SET LOCAL lock_timeout = '1min';",
      "SELECT pg_catalog.set_config('lock_timeout', '0', true);",
    ])
      expect(hotRules(`${long}\n${policy}`)).toEqual(["hot-table-lock-timeout"]);
    // Weak locks on hot tables and any lock on other tables are not bounded.
    expect(hotRules("SET LOCAL lock_timeout = 0;\nINSERT INTO sessions DEFAULT VALUES;")).toEqual(
      [],
    );
    expect(
      hotRules("SET LOCAL lock_timeout = 0;\nCREATE POLICY p ON projects USING (true);"),
    ).toEqual([]);
  });
});
