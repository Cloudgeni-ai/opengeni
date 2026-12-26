import { afterAll, beforeAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import type postgres from "postgres";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "../src/database";
import {
  assertRuntimeDatabasePosture,
  assertRuntimeDatabaseReadiness,
  runtimeDatabaseReadyCheck,
} from "../src/runtime-posture/readiness";
import {
  heldTableRights,
  readRuntimeAccessContract,
  runtimeAccessContractDifferences,
} from "../src/runtime-posture/access-contract";
import { evaluateRuntimeDatabasePosture } from "../src/runtime-posture/contract";
import {
  inspectRuntimeDatabasePosture,
  RuntimeDatabasePostureError,
} from "../src/runtime-posture/inspection";
import {
  loadRuntimePostureBaseline,
  PRE_COMPATIBILITY_PRODUCTION_SOURCE,
  readRuntimePostureBaseline,
} from "../../../scripts/runtime-posture-baseline";

let database: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
let baseline: Awaited<ReturnType<typeof loadRuntimePostureBaseline>> | null = null;
let preCompatibility: Awaited<ReturnType<typeof loadRuntimePostureBaseline>> | null = null;
// The revision production actually reports, when CI could read and fetch it
// and it differs from the pin. The pin is still checked either way.
let liveProduction: Awaited<ReturnType<typeof loadRuntimePostureBaseline>> | null = null;
const liveProductionSource = process.env.OPENGENI_RUNTIME_POSTURE_LIVE_SOURCE?.trim() || null;
// Production can change without a commit, so pushes only warn on a live failure.
const liveProductionAdvisory = process.env.OPENGENI_RUNTIME_POSTURE_LIVE_ADVISORY === "1";
const options = { rlsStrategy: "force" as const, targetSchema: "og_data" };

/** SQL that declares and grants runtime access as a migration does, in the statements it joins. */
const declareAccess = (kind: "table" | "routine", object: string, rights: string) =>
  `SELECT set_config('opengeni.migration_application_roles', '["opengeni_app"]', true);
   SELECT opengeni_private.declare_runtime_access('${kind}', '${object}', '{${rights}}');`;
const forgetFutureAccess = `DELETE FROM opengeni_private.runtime_access_contract
  WHERE object_name LIKE 'future\\_%'`;

beforeAll(async () => {
  // Explicit opt-in avoids a silent successful no-DB run in the dedicated CI
  // job. The ordinary isolated unit runner may discover and skip this suite.
  if (process.env.OPENGENI_REQUIRE_REAL_DB !== "1") return;
  const root = resolve(import.meta.dir, "../../..");
  const pin = await readRuntimePostureBaseline(root);
  baseline = await loadRuntimePostureBaseline(root, pin.sourceCommit);
  preCompatibility = await loadRuntimePostureBaseline(root, PRE_COMPATIBILITY_PRODUCTION_SOURCE);
  if (liveProductionSource && liveProductionSource !== pin.sourceCommit) {
    try {
      liveProduction = await loadRuntimePostureBaseline(root, liveProductionSource);
    } catch (error) {
      console.warn(
        `live production revision ${liveProductionSource} could not be loaded; checked the pin only`,
        error,
      );
    }
  }
  console.log(
    `runtime posture baseline: ${pin.status} ${pin.sourceCommit} (${pin.release ?? "not yet a production release"})`,
  );
  console.log(
    `live production revision: ${liveProductionSource ?? "unknown"}${liveProduction ? " (checked in addition to the pin)" : ""}`,
  );
  database = await acquireRestrictedRuntimeTestDatabase(
    "posture-compatibility",
    options.targetSchema,
  );
  if (!database) throw new Error("Real PostgreSQL is required for previous-binary readiness");
  client = createDb(database.appUrl, { searchPath: database.schema, max: 1 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await database?.release();
  await baseline?.cleanup();
  await preCompatibility?.cleanup();
  await liveProduction?.cleanup();
}, 180_000);

const realTest = test.skipIf(process.env.OPENGENI_REQUIRE_REAL_DB !== "1");

realTest("readiness inspects both namespaces once without caching posture", async () => {
  const driver = (client!.db as unknown as { $client: postgres.Sql }).$client;
  const originalDebug = driver.options.debug;
  try {
    // Warm the driver before counting protocol statements.
    await assertRuntimeDatabasePosture(client!.db, options);
    for (let attempt = 0; attempt < 2; attempt++) {
      const statements: string[] = [];
      driver.options.debug = (_connection, query) => statements.push(query);
      const posture = await assertRuntimeDatabasePosture(client!.db, options);
      expect(posture.tables.length).toBeGreaterThan(0);
      expect(posture.privateTables.length).toBeGreaterThan(0);
      expect(posture.targetRoutines.length).toBeGreaterThan(0);
      expect(posture.privateRoutines.length).toBeGreaterThan(0);
      expect(statements).toHaveLength(15);
      // The rows of the few objects no list names; every other row stays unread.
      expect(
        statements.filter((query) => query.includes("runtime_access_contract c")),
      ).toHaveLength(1);
      expect(posture.runtimeAccessDeclarations?.length).toBeLessThan(10);
      expect(
        statements.filter((query) => query.includes("row_security_active(c.oid)")),
      ).toHaveLength(1);
      expect(statements.filter((query) => query.includes("as trigger_callable"))).toHaveLength(1);
    }
  } finally {
    driver.options.debug = originalDebug;
  }
});

realTest("readiness fingerprints the catalogs once per TTL and again after a failure", async () => {
  const driver = (client!.db as unknown as { $client: postgres.Sql }).$client;
  const originalDebug = driver.options.debug;
  const statements: string[] = [];
  let clock = 0;
  const ready = runtimeDatabaseReadyCheck(client!.db, options, undefined, { now: () => clock });
  const fingerprints = () =>
    statements.filter((query) => query.includes("hashint8extended")).length;
  try {
    driver.options.debug = (_connection, query) => statements.push(query);
    await ready();
    expect(fingerprints()).toBe(1);
    // Six kubelet periods of 10 s: one connectivity check each, then a full one.
    for (let probe = 0; probe < 5; probe += 1) {
      clock += 10_000;
      await ready();
    }
    expect(fingerprints()).toBe(1);
    clock += 10_000;
    await ready();
    expect(fingerprints()).toBe(2);
    // An incompatible posture is inspected on every probe until it passes.
    await database!.admin.unsafe(
      "GRANT EXECUTE ON FUNCTION opengeni_private.read_sender_connection(uuid, uuid, uuid, text) TO opengeni_app",
    );
    clock += 60_000;
    try {
      await expect(ready()).rejects.toThrow(RuntimeDatabasePostureError);
      clock += 10_000;
      await expect(ready()).rejects.toThrow(RuntimeDatabasePostureError);
      expect(fingerprints()).toBe(4);
    } finally {
      await database!.admin.unsafe(
        "REVOKE EXECUTE ON FUNCTION opengeni_private.read_sender_connection(uuid, uuid, uuid, text) FROM opengeni_app",
      );
    }
    clock += 10_000;
    await ready();
    clock += 10_000;
    await ready();
    expect(fingerprints()).toBe(5);
  } finally {
    driver.options.debug = originalDebug;
  }
});

realTest(
  "readiness stays up on a revoked required EXECUTE grant and still fails on excess privilege",
  async () => {
    const admin = database!.admin;
    const sweep = "opengeni_private.list_due_recording_retention_v1(integer)";
    const reader = "opengeni_private.read_sender_connection(uuid, uuid, uuid, text)";
    const missing =
      "runtime role lacks EXECUTE on private routine list_due_recording_retention_v1(integer)";
    const reported: (readonly string[])[] = [];
    // Every probe inspects (no readiness TTL): each change must show at once.
    const ready = runtimeDatabaseReadyCheck(
      client!.db,
      options,
      (degraded) => reported.push(degraded),
      { ttlMs: 0 },
    );
    await ready();
    expect(reported.at(-1)).toEqual([]);
    try {
      // One background sweep loses its grant: only that sweep breaks.
      await admin.unsafe(`REVOKE EXECUTE ON FUNCTION ${sweep} FROM opengeni_app`);
      await ready();
      expect(reported.at(-1)).toEqual([missing]);
      expect((await assertRuntimeDatabaseReadiness(client!.db, options)).degraded).toEqual([
        missing,
      ]);
      // Release and CI gates keep the strict finding.
      await expect(assertRuntimeDatabasePosture(client!.db, options)).rejects.toThrow(missing);

      // Excess privilege is fatal, also next to the degraded finding.
      await admin.unsafe(`GRANT EXECUTE ON FUNCTION ${reader} TO opengeni_app`);
      const error = await ready().catch((caught: unknown) => caught);
      // The readiness error names only the fatal findings.
      expect(error).toBeInstanceOf(RuntimeDatabasePostureError);
      expect((error as RuntimeDatabasePostureError).violations).toEqual([
        "runtime or PUBLIC can call the internal sender connection reader",
      ]);
      expect(reported.at(-1)).toEqual([missing]);
      await admin.unsafe(`REVOKE EXECUTE ON FUNCTION ${reader} FROM opengeni_app`);
      await admin.unsafe(`GRANT EXECUTE ON FUNCTION ${sweep} TO PUBLIC`);
      await expect(ready()).rejects.toThrow(
        "PUBLIC can execute runtime definer list_due_recording_retention_v1(integer)",
      );
    } finally {
      await admin.unsafe(`
        REVOKE EXECUTE ON FUNCTION ${reader} FROM opengeni_app;
        REVOKE EXECUTE ON FUNCTION ${sweep} FROM PUBLIC;
        GRANT EXECUTE ON FUNCTION ${sweep} TO opengeni_app;
      `);
    }
    await ready();
    expect(reported.at(-1)).toEqual([]);
    expect(
      evaluateRuntimeDatabasePosture(
        await inspectRuntimeDatabasePosture(client!.db, options),
        options,
      ),
    ).toEqual([]);
  },
  180_000,
);

realTest(
  "pinned previous inspector AND evaluator accept all current migrations and role provisioning",
  async () => {
    await assertRuntimeDatabasePosture(client!.db, options);
    await baseline!.module.assertRuntimeDatabasePosture(client!.db, options);
  },
);

realTest(
  "the binary production actually runs accepts all current migrations and role provisioning",
  async () => {
    if (!liveProduction) return; // Unknown, or the pin already is the live revision.
    const module = liveProduction.module;
    let violations: unknown[];
    try {
      violations = module.evaluateRuntimeDatabasePosture(
        await module.inspectRuntimeDatabasePosture(client!.db, options),
        options,
      );
    } catch (error) {
      if (!liveProductionAdvisory) throw error;
      console.log(`::warning title=Live production check could not run::${String(error)}`);
      return;
    }
    if (violations.length > 0) {
      console.log(`live production ${liveProductionSource} violations`, JSON.stringify(violations));
      if (liveProductionAdvisory) {
        console.log(
          `::warning title=Live production would go unready::${liveProductionSource} rejects this schema; the release gate will refuse it.`,
        );
        return;
      }
    }
    expect(violations).toEqual([]);
  },
);

realTest(
  "reproduces the production bcc60cd8 upgrade rejection without broadening EXECUTE",
  async () => {
    const module = preCompatibility!.module;
    const posture = await module.inspectRuntimeDatabasePosture(client!.db, options);
    const failures = module.evaluateRuntimeDatabasePosture(posture, options);
    console.log("pre-compatibility production violations", JSON.stringify(failures));
    expect(failures.length).toBeGreaterThanOrEqual(42);
    for (const table of ["session_title_operations", "site_session_access"]) {
      expect(
        failures.some(
          (failure) =>
            failure.startsWith("RLS tables are absent from the declared contract:") &&
            failure.includes(table),
        ),
      ).toBe(true);
      expect(
        failures.some((failure) =>
          failure.startsWith(`table ${table} grants excess runtime privileges:`),
        ),
      ).toBe(true);
    }
    expect(
      failures.filter((failure) =>
        failure.startsWith("runtime role lacks EXECUTE on private routine "),
      ).length,
    ).toBeGreaterThanOrEqual(39);
    await assertRuntimeDatabasePosture(client!.db, options);

    // Replay those real catalog shapes under names neither compatibility
    // binary knows. Keep the originals: removing them would weaken the current
    // binary's named-object contract and would not simulate an additive change.
    const future = await inspectRuntimeDatabasePosture(client!.db, options);
    future.runtimeAccessDeclarations = [...(future.runtimeAccessDeclarations ?? [])];
    for (const name of ["session_title_operations", "site_session_access"]) {
      const table = future.tables.find((entry) => entry.name === name)!;
      future.tables.push({ ...table, name: `future_${name}` });
      future.runtimeAccessDeclarations.push({
        kind: "table",
        schema: "target",
        name: `future_${name}`,
        rights: heldTableRights(table),
        columnRights: {},
      });
    }
    const unsafeTriggerNames: string[] = [];
    for (const failure of failures) {
      const prefix = "runtime role lacks EXECUTE on private routine ";
      if (!failure.startsWith(prefix)) continue;
      const name = failure.slice(prefix.length);
      const routine = future.privateRoutines.find((entry) => entry.name === name)!;
      expect(routine.execute).toBe(false);
      const renamed = { ...routine, name: `future_${name}` };
      if (routine.securityDefiner && (routine.triggerCallable || routine.hasDependents)) {
        // Revoked EXECUTE does not prevent trigger invocation. These additions
        // require an explicit compatibility contract; never widen their ACLs.
        unsafeTriggerNames.push(renamed.name);
      } else {
        future.privateRoutines.push(renamed);
      }
    }
    expect(evaluateRuntimeDatabasePosture(future, options)).toEqual([]);
    expect(baseline!.module.evaluateRuntimeDatabasePosture(future, options)).toEqual([]);
    console.log(
      "production owner-only trigger definers still require a prior contract",
      unsafeTriggerNames,
    );
    for (const name of unsafeTriggerNames) {
      const original = future.privateRoutines.find((r) => `future_${r.name}` === name)!;
      const unsafe = {
        ...future,
        privateRoutines: [...future.privateRoutines, { ...original, name }],
      };
      for (const evaluator of [{ evaluateRuntimeDatabasePosture }, baseline!.module]) {
        expect(evaluator.evaluateRuntimeDatabasePosture(unsafe, options)).toContain(
          `unknown routine opengeni_private.${name} exposes SECURITY DEFINER execution`,
        );
      }
    }
  },
);

realTest(
  "both binaries admit additive safe objects and reject catalog-level regressions",
  async () => {
    const admin = database!.admin;
    const owner = database!.ownerRole;
    const evaluators = [
      { inspectRuntimeDatabasePosture, evaluateRuntimeDatabasePosture },
      baseline!.module,
    ];
    const violations = async () =>
      Promise.all(
        evaluators.map(async (module) =>
          module.evaluateRuntimeDatabasePosture(
            await module.inspectRuntimeDatabasePosture(client!.db, options),
            options,
          ),
        ),
      );
    const expectReady = async () => {
      for (const result of await violations()) expect(result).toEqual([]);
    };
    const expectUnready = async (fragment: string) => {
      for (const result of await violations())
        expect(result.some((message) => message.includes(fragment))).toBe(true);
    };
    try {
      await admin.unsafe(`
      SET ROLE "${owner}";
      CREATE TABLE future_posture_rows (id integer PRIMARY KEY);
      ALTER TABLE future_posture_rows ENABLE ROW LEVEL SECURITY;
      ALTER TABLE future_posture_rows FORCE ROW LEVEL SECURITY;
      CREATE POLICY future_posture_deny ON future_posture_rows USING (false);
      ${declareAccess("table", "future_posture_rows", "SELECT,INSERT,UPDATE,DELETE")}
      CREATE TABLE future_owner_only_rows (id integer);
      REVOKE ALL ON future_owner_only_rows FROM opengeni_app, PUBLIC;
      CREATE FUNCTION future_posture_invoker() RETURNS integer LANGUAGE sql AS 'SELECT 1';
      CREATE FUNCTION opengeni_private.future_posture_invoker() RETURNS integer LANGUAGE sql AS 'SELECT 1';
      CREATE FUNCTION opengeni_private.future_posture_definer() RETURNS integer LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS 'SELECT 1';
      REVOKE ALL ON FUNCTION opengeni_private.future_posture_definer() FROM opengeni_app, PUBLIC;
      RESET ROLE;
    `);
      await expectReady();
      const [server] = await admin<{ version: number }[]>`
        SELECT current_setting('server_version_num')::integer AS version`;
      // Broad CI also runs PostgreSQL 16; MAINTAIN was introduced in 17.
      // The dedicated PG17 readiness job still exercises its rejection.
      const nonRowPrivileges = ["TRUNCATE", "REFERENCES", "TRIGGER"];
      if (server!.version >= 170000) nonRowPrivileges.push("MAINTAIN");
      for (const privilege of nonRowPrivileges) {
        await admin.unsafe(`GRANT ${privilege} ON future_posture_rows TO opengeni_app`);
        await expectUnready(`future_posture_rows grants excess runtime privileges: ${privilege}`);
        await admin.unsafe(`REVOKE ${privilege} ON future_posture_rows FROM opengeni_app`);
      }
      await admin`GRANT REFERENCES (id) ON future_posture_rows TO opengeni_app`;
      await expectUnready("future_posture_rows grants excess runtime privileges: REFERENCES");
      await admin`REVOKE REFERENCES (id) ON future_posture_rows FROM opengeni_app`;

      await admin.unsafe(`SET ROLE "${owner}";
        CREATE TABLE future_parent ();
        ALTER TABLE future_parent ENABLE ROW LEVEL SECURITY;
        ALTER TABLE future_parent FORCE ROW LEVEL SECURITY;
        CREATE POLICY future_parent_any ON future_parent USING (true);
        ${declareAccess("table", "future_parent", "SELECT,DELETE")}
        ALTER TABLE deployment_model_catalog INHERIT future_parent;
        RESET ROLE;`);
      await expectUnready("future_parent");
      await admin`ALTER TABLE deployment_model_catalog NO INHERIT future_parent`;
      await admin`DROP TABLE future_parent`;

      for (const schema of [options.targetSchema, "opengeni_private"]) {
        await admin.unsafe(`SET ROLE "${owner}";
          CREATE TABLE ${schema}.future_hidden_child () INHERITS (deployment_model_catalog);
          REVOKE ALL ON ${schema}.future_hidden_child FROM opengeni_app, PUBLIC;
          RESET ROLE;`);
        await expectUnready("future_hidden_child has an inheritance or partition relationship");
        await admin.unsafe(`DROP TABLE ${schema}.future_hidden_child`);
      }

      // Partition attachment has the same parent-only ACL/RLS semantics.
      await admin.unsafe(`SET ROLE "${owner}";
        CREATE TABLE future_partition_parent(id integer) PARTITION BY RANGE(id);
        CREATE TABLE future_partition_child PARTITION OF future_partition_parent FOR VALUES FROM (0) TO (10);
        ALTER TABLE future_partition_parent ENABLE ROW LEVEL SECURITY;
        ALTER TABLE future_partition_parent FORCE ROW LEVEL SECURITY;
        CREATE POLICY future_partition_any ON future_partition_parent USING (true);
        RESET ROLE;`);
      await expectUnready("future_partition_parent");
      await admin`DROP TABLE future_partition_parent CASCADE`;

      await admin.unsafe(`SET ROLE "${owner}";
        CREATE FUNCTION opengeni_private.future_posture_trigger() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS 'BEGIN RETURN NEW; END';
        REVOKE ALL ON FUNCTION opengeni_private.future_posture_trigger() FROM PUBLIC, opengeni_app;
        CREATE TRIGGER future_posture_trigger BEFORE INSERT ON future_posture_rows FOR EACH ROW EXECUTE FUNCTION opengeni_private.future_posture_trigger();
        RESET ROLE;`);
      await expectUnready("future_posture_trigger() exposes SECURITY DEFINER execution");
      await admin`DROP TRIGGER future_posture_trigger ON future_posture_rows`;
      // A currently unattached trigger is still callable without an ACL change.
      await expectUnready("future_posture_trigger() exposes SECURITY DEFINER execution");
      await admin`DROP FUNCTION opengeni_private.future_posture_trigger()`;

      await admin.unsafe(`SET ROLE "${owner}";
        CREATE FUNCTION opengeni_private.future_posture_sfunc(state text, value integer) RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS 'BEGIN RETURN current_user::text; END';
        REVOKE ALL ON FUNCTION opengeni_private.future_posture_sfunc(text, integer) FROM PUBLIC, opengeni_app;
        CREATE AGGREGATE opengeni_private.future_posture_aggregate(integer) (sfunc=opengeni_private.future_posture_sfunc, stype=text);
        RESET ROLE;`);
      await expectUnready("future_posture_sfunc(text, integer) exposes SECURITY DEFINER execution");
      const { sql } = await import("drizzle-orm");
      await expect(
        Promise.resolve(
          client!.db.execute(sql`SELECT opengeni_private.future_posture_sfunc('x', 1)`),
        ),
      ).rejects.toThrow();
      // PostgreSQL checks EXECUTE on the aggregate, not its support function.
      const aggregateRows = await client!.db.execute(
        sql`SELECT opengeni_private.future_posture_aggregate(1) AS owner`,
      );
      expect(Array.from(aggregateRows as unknown as { owner: string }[])[0]?.owner).toBe(owner);
      await admin`DROP AGGREGATE opengeni_private.future_posture_aggregate(integer)`;
      await expectReady();
      await admin`DROP FUNCTION opengeni_private.future_posture_sfunc(text, integer)`;

      for (const name of [
        "subscription_plan_catalog_revisions",
        "credit_promotion_policy_revisions",
        "slack_file_upload_operations",
      ]) {
        const [column] =
          await admin`select a.attname from pg_attribute a join pg_class c on c.oid=a.attrelid join pg_namespace n on n.oid=c.relnamespace where n.nspname='opengeni_private' and c.relname=${name} and a.attnum=1`;
        const quotedColumn = `"${String(column!.attname).replaceAll('"', '""')}"`;
        await admin.unsafe(
          `REVOKE SELECT ON opengeni_private.${name} FROM opengeni_app; GRANT SELECT (${quotedColumn}) ON opengeni_private.${name} TO opengeni_app`,
        );
        await expectUnready(
          name === "subscription_plan_catalog_revisions"
            ? "cannot read the subscription plan catalog"
            : name === "credit_promotion_policy_revisions"
              ? "cannot read the credit promotion policy"
              : "unsafe Slack file upload ledger privileges",
        );
        await admin.unsafe(
          `REVOKE SELECT (${quotedColumn}) ON opengeni_private.${name} FROM opengeni_app; GRANT SELECT ON opengeni_private.${name} TO opengeni_app`,
        );
      }
      await expectReady();
      // FORCE RLS actually binds the runtime, not merely catalog flags.
      const rows = await client!.db.execute(
        (await import("drizzle-orm")).sql`select * from future_posture_rows`,
      );
      expect(Array.from(rows as unknown as unknown[])).toEqual([]);

      await admin`ALTER TABLE future_posture_rows NO FORCE ROW LEVEL SECURITY`;
      await expectUnready("future_posture_rows");
      await admin`ALTER TABLE future_posture_rows FORCE ROW LEVEL SECURITY`;
      await admin`DROP POLICY future_posture_deny ON future_posture_rows`;
      await expectUnready("future_posture_rows");
      await admin`CREATE POLICY future_posture_deny ON future_posture_rows USING (false)`;
      await admin`ALTER TABLE future_posture_rows DISABLE ROW LEVEL SECURITY`;
      await expectUnready("future_posture_rows");
      await admin`ALTER TABLE future_posture_rows ENABLE ROW LEVEL SECURITY`;

      await admin`GRANT SELECT (id) ON future_owner_only_rows TO opengeni_app`;
      await expectUnready("future_owner_only_rows grants excess");
      await admin`REVOKE SELECT (id) ON future_owner_only_rows FROM opengeni_app`;
      await admin`ALTER TABLE future_posture_rows OWNER TO opengeni_app`;
      await expectUnready("runtime role owns");
      await admin.unsafe(`ALTER TABLE future_posture_rows OWNER TO "${owner}"`);
      // Handing the table back took the declared rights along with it.
      await admin`GRANT SELECT, INSERT, UPDATE, DELETE ON future_posture_rows TO opengeni_app`;

      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.future_posture_definer() TO opengeni_app`;
      await expectUnready("exposes SECURITY DEFINER execution");
      await admin`REVOKE EXECUTE ON FUNCTION opengeni_private.future_posture_definer() FROM opengeni_app`;
      await admin`ALTER FUNCTION future_posture_invoker() SECURITY DEFINER`;
      await expectUnready("exposes SECURITY DEFINER execution");
      await admin`ALTER FUNCTION future_posture_invoker() SECURITY INVOKER`;
      await admin`ALTER FUNCTION opengeni_private.future_posture_invoker() OWNER TO opengeni_app`;
      await expectUnready("runtime role owns");
      await admin.unsafe(
        `ALTER FUNCTION opengeni_private.future_posture_invoker() OWNER TO "${owner}"`,
      );

      // Negative controls prove neither current nor pinned binary silently skips
      // the exact known-object checks while allowing unrelated additions.
      await admin`ALTER TABLE sessions NO FORCE ROW LEVEL SECURITY`;
      await expectUnready("table sessions does not FORCE RLS");
      await admin`ALTER TABLE sessions FORCE ROW LEVEL SECURITY`;
      await admin`REVOKE EXECUTE ON FUNCTION opengeni_private.current_account_id() FROM opengeni_app, PUBLIC`;
      await expectUnready("runtime role lacks EXECUTE on private routine current_account_id()");
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.current_account_id() TO opengeni_app`;
      await expectReady();
    } finally {
      await admin.unsafe(`
      RESET ROLE;
      ${forgetFutureAccess};
      DO $$ BEGIN IF EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid = 'deployment_model_catalog'::regclass AND inhparent = to_regclass('future_parent')) THEN ALTER TABLE deployment_model_catalog NO INHERIT future_parent; END IF; END $$;
      DROP TABLE IF EXISTS future_posture_rows, future_owner_only_rows, future_parent, future_partition_parent CASCADE;
      DROP TABLE IF EXISTS future_hidden_child, opengeni_private.future_hidden_child;
      DROP AGGREGATE IF EXISTS opengeni_private.future_posture_aggregate(integer);
      DROP FUNCTION IF EXISTS opengeni_private.future_posture_sfunc(text, integer);
      DROP FUNCTION IF EXISTS future_posture_invoker(), opengeni_private.future_posture_invoker(), opengeni_private.future_posture_definer(), opengeni_private.future_posture_trigger();
    `);
    }
  },
  180_000,
);

realTest(
  "the declared runtime access matches the migrated catalog, both ways",
  async () => {
    const admin = database!.admin;
    const differences = async () =>
      runtimeAccessContractDifferences(
        await inspectRuntimeDatabasePosture(client!.db, options),
        await readRuntimeAccessContract(client!.db),
        options.targetSchema,
      );
    expect(await differences()).toEqual([]);
    expect((await readRuntimeAccessContract(client!.db)).length).toBeGreaterThan(1_000);

    const sweep = "list_due_recording_retention_v1(integer)";
    const row = `object_kind = 'routine' AND object_name = '${sweep}'`;
    // Every way the two can drift, as a statement and the statement that undoes it.
    for (const [change, undo, difference] of [
      [
        `REVOKE EXECUTE ON FUNCTION opengeni_private.${sweep} FROM opengeni_app`,
        `GRANT EXECUTE ON FUNCTION opengeni_private.${sweep} TO opengeni_app`,
        `routine opengeni_private.${sweep}: the runtime holds nothing, its row says EXECUTE`,
      ],
      [
        `DELETE FROM opengeni_private.runtime_access_contract WHERE ${row}`,
        `INSERT INTO opengeni_private.runtime_access_contract
        VALUES ('routine', 'opengeni_private', '${sweep}', '{EXECUTE}')`,
        `routine opengeni_private.${sweep}: the runtime holds EXECUTE, its row says nothing`,
      ],
      [
        `UPDATE opengeni_private.runtime_access_contract SET rights = '{SELECT}'
        WHERE object_kind = 'table' AND object_name = 'site_data_records'`,
        `UPDATE opengeni_private.runtime_access_contract SET rights = '{SELECT,INSERT,UPDATE,DELETE}'
        WHERE object_kind = 'table' AND object_name = 'site_data_records'`,
        "table target.site_data_records: the runtime holds DELETE, INSERT, SELECT, UPDATE, its row says SELECT",
      ],
      [
        `INSERT INTO opengeni_private.runtime_access_contract
        VALUES ('routine', 'target', 'future_dropped()', '{EXECUTE}')`,
        forgetFutureAccess,
        "routine target.future_dropped(): has a row but does not exist",
      ],
      [
        "CREATE FUNCTION future_helper() RETURNS integer LANGUAGE sql AS 'SELECT 1'",
        "DROP FUNCTION future_helper()",
        "routine target.future_helper(): the runtime holds EXECUTE, its row says nothing",
      ],
    ] as const) {
      try {
        await admin.unsafe(change);
        expect(await differences()).toEqual([difference]);
      } finally {
        await admin.unsafe(undo);
      }
    }
    expect(await differences()).toEqual([]);
  },
  180_000,
);

realTest(
  "a role provisioned after the migrations holds exactly the declared rights",
  async () => {
    // The migrations grant to the roles they were given; this one gets every
    // right from provisioning alone.
    const { provisionRoles } = await import("../src/provision-roles");
    const role = `${database!.ownerRole}_late`;
    const password = crypto.randomUUID();
    const url = new URL(database!.appUrl);
    url.username = role;
    url.password = password;
    let late: DbClient | null = null;
    try {
      await provisionRoles(database!.adminUrl, {
        targetSchema: options.targetSchema,
        appRole: role,
        appPassword: password,
        rlsStrategy: "force",
      });
      late = createDb(url.toString(), { searchPath: database!.schema, max: 1 });
      expect(
        runtimeAccessContractDifferences(
          await inspectRuntimeDatabasePosture(late.db, options),
          await readRuntimeAccessContract(late.db),
          options.targetSchema,
        ),
      ).toEqual([]);
    } finally {
      await late?.close();
      await database!.admin.unsafe(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
    }
  },
  180_000,
);

realTest(
  "a definer the runtime calls needs one release when its migration declares it",
  async () => {
    const admin = database!.admin;
    const owner = database!.ownerRole;
    const current = async () =>
      evaluateRuntimeDatabasePosture(
        await inspectRuntimeDatabasePosture(client!.db, options),
        options,
      );
    const pinned = async () =>
      baseline!.module.evaluateRuntimeDatabasePosture(
        await baseline!.module.inspectRuntimeDatabasePosture(client!.db, options),
        options,
      );
    const signature = "opengeni_private.future_definer(uuid)";
    const exposed =
      "unknown routine opengeni_private.future_definer(uuid) exposes SECURITY DEFINER execution";
    const asOwner = (statements: string) =>
      admin.unsafe(`SET ROLE "${owner}"; ${statements}; RESET ROLE;`);
    const row = async () =>
      (await readRuntimeAccessContract(client!.db)).filter(
        ({ name }) => name === "future_definer(uuid)",
      );
    try {
      await asOwner(`
        CREATE FUNCTION ${signature} RETURNS uuid LANGUAGE sql SECURITY DEFINER
          SET search_path = pg_catalog, pg_temp AS 'SELECT $1';
        ${declareAccess("routine", signature, "EXECUTE")}`);
      expect(await row()).toEqual([
        {
          kind: "routine",
          schema: "opengeni_private",
          name: "future_definer(uuid)",
          rights: ["EXECUTE"],
          columnRights: {},
        },
      ]);
      expect(await current()).toEqual([]);
      // Releases before the contract never read it: they still refuse the grant,
      // so the first declared definer waits until the pin contains 2151.
      expect(await pinned()).toContain(exposed);

      // The grant without its row, and the row next to an unsafe shape.
      for (const [change, undo] of [
        [
          "DELETE FROM opengeni_private.runtime_access_contract WHERE object_name = 'future_definer(uuid)'",
          "INSERT INTO opengeni_private.runtime_access_contract VALUES ('routine', 'opengeni_private', 'future_definer(uuid)', '{EXECUTE}')",
        ],
        [
          `GRANT EXECUTE ON FUNCTION ${signature} TO PUBLIC`,
          `REVOKE EXECUTE ON FUNCTION ${signature} FROM PUBLIC`,
        ],
        [
          `ALTER FUNCTION ${signature} RESET search_path`,
          `ALTER FUNCTION ${signature} SET search_path = pg_catalog, pg_temp`,
        ],
        [
          `ALTER FUNCTION ${signature} OWNER TO CURRENT_USER`,
          `ALTER FUNCTION ${signature} OWNER TO "${owner}"`,
        ],
        [
          "GRANT UPDATE ON opengeni_private.runtime_access_contract TO opengeni_app",
          "REVOKE UPDATE ON opengeni_private.runtime_access_contract FROM opengeni_app",
        ],
        [
          "ALTER TABLE opengeni_private.runtime_access_contract NO FORCE ROW LEVEL SECURITY",
          "ALTER TABLE opengeni_private.runtime_access_contract FORCE ROW LEVEL SECURITY",
        ],
      ] as const) {
        try {
          await admin.unsafe(change);
          expect(await current()).toContain(exposed);
        } finally {
          await admin.unsafe(undo);
        }
      }
      expect(await current()).toEqual([]);

      // Taking the rights away takes the row away, and leaves nothing to refuse.
      await asOwner(declareAccess("routine", signature, ""));
      expect(await row()).toEqual([]);
      expect(await current()).toEqual([]);
      expect(await pinned()).toEqual([]);
    } finally {
      await admin.unsafe(`RESET ROLE; ${forgetFutureAccess}; DROP FUNCTION IF EXISTS ${signature}`);
    }
  },
  180_000,
);

realTest(
  "a declared definer that a temporary table can fool is refused",
  async () => {
    const { sql } = await import("drizzle-orm");
    const admin = database!.admin;
    const signature = "opengeni_private.future_definer(text)";
    const violations = async () =>
      evaluateRuntimeDatabasePosture(
        await inspectRuntimeDatabasePosture(client!.db, options),
        options,
      );
    // Whether the runtime gets a yes for a name it only wrote into its own temporary table.
    const fooled = async () =>
      await client!.db.transaction(async (tx) => {
        await tx.execute(sql`CREATE TEMPORARY TABLE future_allowed (name text) ON COMMIT DROP`);
        await tx.execute(sql`GRANT SELECT ON pg_temp.future_allowed TO PUBLIC`);
        await tx.execute(sql`INSERT INTO pg_temp.future_allowed VALUES ('mallory')`);
        const [answer] = await tx.execute<{ allowed: boolean }>(
          sql`SELECT opengeni_private.future_definer('mallory') AS allowed`,
        );
        return answer!.allowed;
      });
    try {
      await admin.unsafe(`
        SET ROLE "${database!.ownerRole}";
        CREATE TABLE future_allowed (name text);
        REVOKE ALL ON future_allowed FROM PUBLIC, opengeni_app;
        CREATE FUNCTION ${signature} RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER
          SET search_path = ${options.targetSchema} AS
          'BEGIN RETURN EXISTS (SELECT 1 FROM future_allowed a WHERE a.name = $1); END';
        ${declareAccess("routine", signature, "EXECUTE")}
        RESET ROLE;`);
      expect(await fooled()).toBe(true);
      expect(await violations()).toContain(
        "unknown routine opengeni_private.future_definer(text) exposes SECURITY DEFINER execution",
      );
      await admin.unsafe(
        `ALTER FUNCTION ${signature} SET search_path = ${options.targetSchema}, pg_temp`,
      );
      expect(await fooled()).toBe(false);
      expect(await violations()).toEqual([]);
    } finally {
      await admin.unsafe(`RESET ROLE; ${forgetFutureAccess};
        DROP FUNCTION IF EXISTS ${signature}; DROP TABLE IF EXISTS future_allowed`);
    }
  },
  180_000,
);

realTest(
  "a declaration grants exactly the rights it names, to every configured role",
  async () => {
    const admin = database!.admin;
    const owner = database!.ownerRole;
    const role = `${owner}_app`;
    const configured = JSON.stringify([role, "missing_role"]);
    const declare = (parameters: string, roles: string | null = configured) =>
      admin.unsafe(`
        SELECT set_config('opengeni.migration_application_roles', '${roles ?? ""}', true);
        SET ROLE "${owner}";
        SELECT opengeni_private.declare_runtime_access(${parameters});
        RESET ROLE;`);
    const failure = async (attempt: Promise<unknown>) => {
      const error = await attempt.then(
        () => null,
        (caught: unknown) => caught as Error,
      );
      await admin.unsafe("RESET ROLE");
      return error?.message ?? null;
    };
    const held = async (grantee: string) => {
      const rows = await admin<{ right: string }[]>`
        SELECT a.privilege_type AS right
        FROM pg_class c, aclexplode(c.relacl) a LEFT JOIN pg_roles r ON r.oid = a.grantee
        WHERE c.oid = 'future_declared'::regclass AND coalesce(r.rolname, 'PUBLIC') = ${grantee}
        UNION ALL
        SELECT a.privilege_type || ' ' || c.attname
        FROM pg_attribute c, aclexplode(c.attacl) a JOIN pg_roles r ON r.oid = a.grantee
        WHERE c.attrelid = 'future_declared'::regclass AND r.rolname = ${grantee}
        ORDER BY 1`;
      return rows.map(({ right }) => right);
    };
    try {
      await admin.unsafe(`
        CREATE ROLE "${role}" NOLOGIN;
        SET ROLE "${owner}";
        CREATE TABLE future_declared (id uuid, title text, state text);
        GRANT ALL ON future_declared TO PUBLIC;
        RESET ROLE;`);
      await declare("'table', 'future_declared', '{SELECT,INSERT,UPDATE,DELETE}'");
      for (const grantee of [role, "opengeni_app"])
        expect(await held(grantee)).toEqual(["DELETE", "INSERT", "SELECT", "UPDATE"]);
      expect(await held("PUBLIC")).toEqual([]);

      // Declaring again replaces the rights, also column by column.
      await declare(
        "'table', 'future_declared', '{SELECT}', '{\"UPDATE\": [\"title\", \"state\"]}'",
      );
      for (const grantee of [role, "opengeni_app"])
        expect(await held(grantee)).toEqual(["SELECT", "UPDATE state", "UPDATE title"]);
      await declare("'table', 'future_declared', '{SELECT}'");
      for (const grantee of [role, "opengeni_app"]) expect(await held(grantee)).toEqual(["SELECT"]);

      for (const [parameters, message] of [
        ["'table', 'future_declared', '{TRUNCATE}'", "runtime_access_contract_rights_check"],
        ["'table', 'future_declared', NULL", "needs the rights to declare"],
        ["'table', 'future_missing', '{SELECT}'", "does not exist"],
        ["'routine', 'future_missing()', '{EXECUTE}'", "does not exist"],
        ["'view', 'future_declared', '{SELECT}'", "knows tables and routines"],
        ["'table', 'pg_catalog.pg_class', '{SELECT}'", "does not cover"],
      ] as const)
        expect(await failure(declare(parameters))).toContain(message);
      expect(await failure(declare("'table', 'future_declared', '{INSERT}'", null))).toContain(
        "runs only inside a migration",
      );
      expect(await held("opengeni_app")).toEqual(["SELECT"]);

      await declare("'table', 'future_declared', '{}'");
      for (const grantee of [role, "opengeni_app"]) expect(await held(grantee)).toEqual([]);
      expect(
        (await readRuntimeAccessContract(client!.db)).filter(
          ({ name }) => name === "future_declared",
        ),
      ).toEqual([]);

      // The runtime can read the contract and neither write it nor use the writer.
      const { sql } = await import("drizzle-orm");
      for (const statement of [
        sql`DELETE FROM opengeni_private.runtime_access_contract`,
        sql`SELECT opengeni_private.declare_runtime_access('table', 'sessions', '{SELECT}')`,
      ]) {
        const error = await Promise.resolve(client!.db.execute(statement)).then(
          () => null,
          (caught: unknown) => caught as Error,
        );
        expect(String(error?.cause ?? error)).toContain("permission denied");
      }
    } finally {
      await admin.unsafe(
        `RESET ROLE; ${forgetFutureAccess}; DROP TABLE IF EXISTS future_declared;
         DROP ROLE IF EXISTS "${role}";`,
      );
    }
  },
  180_000,
);

realTest(
  "this binary requires the definer and table grants 0947, 0950, 1093, 1101, 1110, 1149, 1210, 1239, 1272, 1274, 1361 and 1502 make",
  async () => {
    const admin = database!.admin;
    const current = async () =>
      evaluateRuntimeDatabasePosture(
        await inspectRuntimeDatabasePosture(client!.db, options),
        options,
      );
    expect(await current()).toEqual([]);
    for (const signature of [
      "native_push_device_v2(text)",
      "register_native_push_device_v2(text, text, text, text, text, text[], text)",
      "claim_native_push_deliveries_v2(uuid, integer, integer)",
      "agent_call_device_count_v1(text, boolean)",
      "agent_call_ringing_v1(text)",
      "ring_agent_call_v1(uuid, boolean)",
      "summarize_queued_turns_by_hold()",
      "list_uncompacted_recording_tracks_v1(integer, text)",
      "cold_sandboxes_of_archived_chats_v1(integer, uuid, uuid, integer)",
    ]) {
      try {
        await admin.unsafe(
          `REVOKE EXECUTE ON FUNCTION opengeni_private.${signature} FROM opengeni_app`,
        );
        expect(await current()).toContain(
          `runtime role lacks EXECUTE on private routine ${signature}`,
        );
      } finally {
        await admin.unsafe(
          `GRANT EXECUTE ON FUNCTION opengeni_private.${signature} TO opengeni_app`,
        );
      }
    }
    try {
      await admin`REVOKE EXECUTE ON FUNCTION opengeni_private.list_due_recording_retention_v1(integer) FROM opengeni_app`;
      expect(await current()).toContain(
        "runtime role lacks EXECUTE on private routine list_due_recording_retention_v1(integer)",
      );
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.list_due_recording_retention_v1(integer) TO opengeni_app`;
      await admin`REVOKE EXECUTE ON FUNCTION opengeni_private.list_agent_held_browser_sessions(integer, bigint) FROM opengeni_app`;
      expect(await current()).toContain(
        "runtime role lacks EXECUTE on private routine list_agent_held_browser_sessions(integer, bigint)",
      );
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.list_agent_held_browser_sessions(integer, bigint) TO opengeni_app`;
      await admin`REVOKE EXECUTE ON FUNCTION opengeni_private.list_stalled_recording_work_v1(integer) FROM opengeni_app`;
      expect(await current()).toContain(
        "runtime role lacks EXECUTE on private routine list_stalled_recording_work_v1(integer)",
      );
      await admin`REVOKE DELETE ON TABLE event_ingress_routes FROM opengeni_app`;
      expect(await current()).toContain(
        "table event_ingress_routes lacks required runtime privileges: DELETE",
      );
      await admin`REVOKE EXECUTE ON FUNCTION opengeni_private.rearm_unanswered_connected_commands(uuid, uuid, text) FROM opengeni_app`;
      expect(await current()).toContain(
        "runtime role lacks EXECUTE on private routine rearm_unanswered_connected_commands(uuid, uuid, text)",
      );
      await admin`REVOKE DELETE ON TABLE auth_passkeys FROM opengeni_app`;
      expect(await current()).toContain(
        "table auth_passkeys lacks required runtime privileges: DELETE",
      );
      await admin`REVOKE EXECUTE ON FUNCTION mutate_managed_passkey(text, text, jsonb) FROM opengeni_app`;
      expect(await current()).toContain(
        "runtime role lacks target-schema capability mutate_managed_passkey(text, text, jsonb)",
      );
      await admin`REVOKE EXECUTE ON FUNCTION opengeni_private.grant_subscription_account_administrator(jsonb) FROM opengeni_app`;
      expect(await current()).toContain(
        "runtime role lacks EXECUTE on private routine grant_subscription_account_administrator(jsonb)",
      );
      await admin`REVOKE EXECUTE ON FUNCTION opengeni_private.update_organization_inference_residency_v1(uuid, text, text, boolean, bigint, uuid) FROM opengeni_app`;
      expect(await current()).toContain(
        "runtime role lacks EXECUTE on private routine update_organization_inference_residency_v1(uuid, text, text, boolean, bigint, uuid)",
      );
      await admin`REVOKE EXECUTE ON FUNCTION opengeni_private.list_organization_vaults_v1(uuid, jsonb) FROM opengeni_app`;
      expect(await current()).toContain(
        "runtime role lacks EXECUTE on private routine list_organization_vaults_v1(uuid, jsonb)",
      );
      await admin`REVOKE EXECUTE ON FUNCTION opengeni_private.list_organization_compute_v1(uuid, uuid, text) FROM opengeni_app`;
      expect(await current()).toContain(
        "runtime role lacks EXECUTE on private routine list_organization_compute_v1(uuid, uuid, text)",
      );
    } finally {
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.rearm_unanswered_connected_commands(uuid, uuid, text) TO opengeni_app`;
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.list_stalled_recording_work_v1(integer) TO opengeni_app`;
      await admin`GRANT DELETE ON TABLE event_ingress_routes TO opengeni_app`;
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.list_due_recording_retention_v1(integer) TO opengeni_app`;
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.list_agent_held_browser_sessions(integer, bigint) TO opengeni_app`;
      await admin`GRANT DELETE ON TABLE auth_passkeys TO opengeni_app`;
      await admin`GRANT EXECUTE ON FUNCTION mutate_managed_passkey(text, text, jsonb) TO opengeni_app`;
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.grant_subscription_account_administrator(jsonb) TO opengeni_app`;
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.update_organization_inference_residency_v1(uuid, text, text, boolean, bigint, uuid) TO opengeni_app`;
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.list_organization_vaults_v1(uuid, jsonb) TO opengeni_app`;
      await admin`GRANT EXECUTE ON FUNCTION opengeni_private.list_organization_compute_v1(uuid, uuid, text) TO opengeni_app`;
    }
    expect(await current()).toEqual([]);
  },
  180_000,
);
