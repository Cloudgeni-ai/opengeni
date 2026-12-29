import { afterAll, beforeAll, expect, test } from "bun:test";
import { resolve } from "node:path";
import { sql } from "drizzle-orm";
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
  type RuntimeDatabaseDegradedListener,
} from "../src/runtime-posture/readiness";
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
      expect(statements).toHaveLength(19);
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
    for (const name of ["session_title_operations", "site_session_access"]) {
      const table = future.tables.find((entry) => entry.name === name)!;
      future.tables.push({ ...table, name: `future_${name}` });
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
      GRANT SELECT, INSERT, UPDATE, DELETE ON future_posture_rows TO opengeni_app;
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
        GRANT SELECT, DELETE ON future_parent TO opengeni_app;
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

realTest(
  "readiness reports missing and extra permissions the strict contract doesn't judge, and stays up",
  async () => {
    const admin = database!.admin;
    // The first migration gives these to its owner. Provisioning takes them
    // back only when it runs as that owner, which it doesn't here.
    await admin.unsafe(
      `ALTER DEFAULT PRIVILEGES FOR ROLE "${database!.ownerRole}" IN SCHEMA og_data REVOKE ALL ON TABLES FROM opengeni_app`,
    );
    // Any login may set default privileges for itself. Without CREATE in
    // Opengeni's schemas they have no effect there.
    const powerless = `${database!.ownerRole}_powerless`;
    await admin.unsafe(`CREATE ROLE "${powerless}";
      ALTER DEFAULT PRIVILEGES FOR ROLE "${powerless}" GRANT SELECT ON TABLES TO opengeni_app;
      CREATE VIEW og_data.future_posture_view AS SELECT 1 AS one;`);
    const [{ role: adminRole }] = (await admin`select current_user::text as role`) as unknown as [
      { role: string },
    ];
    const reported: { degraded: readonly string[]; unexpected: readonly string[] | undefined }[] =
      [];
    const ready = runtimeDatabaseReadyCheck(
      client!.db,
      options,
      (degraded, _fatal, unexpected, unread) => {
        expect(unread).toEqual([]);
        reported.push({ degraded, unexpected });
      },
      { ttlMs: 0 },
    );
    await ready();
    expect(reported.at(-1)).toEqual({ degraded: [], unexpected: [] });
    const jobs = "og_data_jobs";
    const missing: [change: string, undo: string, finding: string][] = [
      [
        "REVOKE USAGE ON SEQUENCE og_data.site_host_generation_seq FROM opengeni_app",
        "GRANT USAGE ON SEQUENCE og_data.site_host_generation_seq TO opengeni_app",
        "runtime role lacks USAGE on sequence site_host_generation_seq",
      ],
      [
        "REVOKE EXECUTE ON FUNCTION og_data.preference_registry_lock_heads(uuid[]) FROM opengeni_app, PUBLIC",
        "GRANT EXECUTE ON FUNCTION og_data.preference_registry_lock_heads(uuid[]) TO opengeni_app",
        "runtime role lacks EXECUTE on routine og_data.preference_registry_lock_heads(uuid[])",
      ],
      [
        "REVOKE EXECUTE ON FUNCTION opengeni_private.continue_session_waiting_work_v1(uuid, uuid, uuid) FROM opengeni_app",
        "GRANT EXECUTE ON FUNCTION opengeni_private.continue_session_waiting_work_v1(uuid, uuid, uuid) TO opengeni_app",
        "runtime role lacks EXECUTE on routine opengeni_private.continue_session_waiting_work_v1(uuid, uuid, uuid)",
      ],
      ...["SELECT", "INSERT", "UPDATE"].map((privilege): [string, string, string] => [
        `REVOKE ${privilege} ON opengeni_private.organization_signup_current_use_cases FROM opengeni_app`,
        `GRANT ${privilege} ON opengeni_private.organization_signup_current_use_cases TO opengeni_app`,
        `runtime role lacks ${privilege} on private table organization_signup_current_use_cases`,
      ]),
    ];
    const extra: [change: string, undo: string, finding: string][] = [
      [
        `GRANT CREATE ON SCHEMA ${jobs} TO opengeni_app`,
        `REVOKE CREATE ON SCHEMA ${jobs} FROM opengeni_app`,
        `runtime role holds CREATE on schema ${jobs}`,
      ],
      [
        `GRANT TRUNCATE ON ${jobs}.job TO opengeni_app`,
        `REVOKE TRUNCATE ON ${jobs}.job FROM opengeni_app`,
        `runtime role holds TRUNCATE on table ${jobs}.job`,
      ],
      [
        "GRANT UPDATE ON SEQUENCE og_data.site_host_generation_seq TO opengeni_app",
        "REVOKE UPDATE ON SEQUENCE og_data.site_host_generation_seq FROM opengeni_app",
        "runtime role holds UPDATE on sequence og_data.site_host_generation_seq",
      ],
      [
        "GRANT SELECT ON og_data.sessions TO opengeni_app WITH GRANT OPTION",
        "REVOKE GRANT OPTION FOR SELECT ON og_data.sessions FROM opengeni_app",
        "runtime role can grant SELECT on og_data.sessions to others",
      ],
      [
        "ALTER DEFAULT PRIVILEGES IN SCHEMA og_data GRANT SELECT ON TABLES TO opengeni_app",
        "ALTER DEFAULT PRIVILEGES IN SCHEMA og_data REVOKE SELECT ON TABLES FROM opengeni_app",
        `runtime role gets SELECT on future tables in schema og_data created by ${adminRole}`,
      ],
      [
        "GRANT SELECT ON og_data.future_posture_view TO opengeni_app",
        "REVOKE SELECT ON og_data.future_posture_view FROM opengeni_app",
        "runtime role holds SELECT on view og_data.future_posture_view",
      ],
      [
        "GRANT CREATE ON SCHEMA opengeni_host_export TO opengeni_app",
        "REVOKE CREATE ON SCHEMA opengeni_host_export FROM opengeni_app",
        "runtime role holds CREATE on schema opengeni_host_export",
      ],
      [
        "GRANT EXECUTE ON FUNCTION opengeni_private.subscription_plan_definition(text) TO PUBLIC",
        "REVOKE EXECUTE ON FUNCTION opengeni_private.subscription_plan_definition(text) FROM PUBLIC",
        "runtime role holds EXECUTE on withheld private routine subscription_plan_definition(text)",
      ],
      [
        "GRANT USAGE ON SCHEMA opengeni_host_export TO opengeni_app",
        "REVOKE USAGE ON SCHEMA opengeni_host_export FROM opengeni_app",
        "runtime role holds USAGE on schema opengeni_host_export",
      ],
      [
        "GRANT EXECUTE ON FUNCTION opengeni_host_export.allocate_host_export_cursors(text, integer) TO opengeni_app",
        "REVOKE EXECUTE ON FUNCTION opengeni_host_export.allocate_host_export_cursors(text, integer) FROM opengeni_app",
        "runtime role holds EXECUTE on routine opengeni_host_export.allocate_host_export_cursors(text, integer)",
      ],
    ];
    for (const [kind, cases] of [
      ["degraded", missing],
      ["unexpected", extra],
    ] as const) {
      for (const [change, undo, finding] of cases) {
        try {
          await admin.unsafe(change);
          await ready();
          expect(reported.at(-1)).toEqual({ degraded: [], unexpected: [], [kind]: [finding] });
          // Release and CI gates are as strict as before.
          await assertRuntimeDatabasePosture(client!.db, options);
        } finally {
          await admin.unsafe(undo);
        }
      }
    }
    await ready();
    expect(reported.at(-1)).toEqual({ degraded: [], unexpected: [] });
    await admin.unsafe(`DROP VIEW og_data.future_posture_view;
      DROP OWNED BY "${powerless}"; DROP ROLE "${powerless}"`);
  },
  180_000,
);

realTest(
  "a server whose role may not read the permission report still starts, and says what it couldn't check",
  async () => {
    const admin = database!.admin;
    const reported: Parameters<RuntimeDatabaseDegradedListener>[] = [];
    // One cached check, like a serving process, across all changes.
    const ready = runtimeDatabaseReadyCheck(
      client!.db,
      options,
      (...report) => reported.push(report),
      { ttlMs: 0 },
    );
    const complete: Parameters<RuntimeDatabaseDegradedListener> = [[], [], [], []];
    await ready();
    expect(reported.at(-1)).toEqual(complete);
    const privilegeFunction = "pg_catalog.has_sequence_privilege(name, oid, text)";
    for (const [object, unread] of [
      ["TABLE pg_catalog.pg_default_acl", ["unexpected"]],
      [`FUNCTION ${privilegeFunction}`, ["missing", "unexpected"]],
    ] as const) {
      const privilege = object.startsWith("TABLE") ? "SELECT" : "EXECUTE";
      try {
        await admin.unsafe(`REVOKE ${privilege} ON ${object} FROM PUBLIC`);
        // Startup inspects without a cache.
        const startup = await assertRuntimeDatabaseReadiness(client!.db, options, (...report) =>
          reported.push(report),
        );
        expect(startup.degraded).toEqual([]);
        const refused = unread.map((kind) => ({
          kind,
          reason: expect.stringContaining("42501 permission denied"),
        }));
        expect(reported.at(-1)).toEqual([[], [], [], refused]);
        await ready();
        expect(reported.at(-1)).toEqual([[], [], [], refused]);
        await assertRuntimeDatabasePosture(client!.db, options);
      } finally {
        await admin.unsafe(`GRANT ${privilege} ON ${object} TO PUBLIC`);
      }
      // An incomplete report isn't kept.
      await ready();
      expect(reported.at(-1)).toEqual(complete);
    }
    // Nor after a failure that leaves the catalogs as they were.
    let failures = 2;
    const flaky = new Proxy(client!.db, {
      get(db, key) {
        if (key !== "transaction") return Reflect.get(db, key);
        return (run: (tx: typeof db) => Promise<unknown>, config?: object) =>
          db.transaction(async (tx) => {
            const savepoint = tx.transaction.bind(tx);
            tx.transaction = (async (query: Parameters<typeof savepoint>[0]) =>
              failures-- > 0
                ? await savepoint((nested) => nested.execute(sql`select 1 / 0`))
                : await savepoint(query)) as typeof tx.transaction;
            return await run(tx as unknown as typeof db);
          }, config);
      },
    });
    const retried = runtimeDatabaseReadyCheck(
      flaky,
      options,
      (...report) => reported.push(report),
      { ttlMs: 0 },
    );
    await retried();
    expect(reported.at(-1)?.[3]?.map(({ kind }) => kind)).toEqual(["missing", "unexpected"]);
    await retried();
    expect(reported.at(-1)).toEqual(complete);
  },
  180_000,
);
