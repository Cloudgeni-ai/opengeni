import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  acquireOwnerMigratedTestDatabase,
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "../src/database";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { assertRuntimeDatabasePosture } from "../src/runtime-posture/readiness";
import { evaluateRuntimeDatabasePosture } from "../src/runtime-posture/contract";
import { inspectRuntimeDatabasePosture } from "../src/runtime-posture/inspection";
import { RETIRING_SCOPED_KNOWLEDGE_ROUTINES } from "../src/runtime-posture/authority-routines";
import { RETIRING_FEATURE_TABLES } from "../src/runtime-posture/retiring-features";
import { RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES } from "../src/runtime-posture/target-schema-routines";

let database: RestrictedRuntimeTestDatabase | null = null;
let client: DbClient | null = null;
const options = { rlsStrategy: "force" as const, targetSchema: "og_retiring" };
const realTest = test.skipIf(process.env.OPENGENI_REQUIRE_REAL_DB !== "1");

beforeAll(async () => {
  if (process.env.OPENGENI_REQUIRE_REAL_DB !== "1") return;
  database = await acquireRestrictedRuntimeTestDatabase(
    "retiring-feature-posture",
    options.targetSchema,
  );
  if (!database) throw new Error("Real PostgreSQL is required for retirement readiness");
  client = createDb(database.appUrl, { searchPath: database.schema, max: 1 });
}, 180_000);

afterAll(async () => {
  await client?.close();
  await database?.release();
}, 180_000);

realTest("the restricted inspector observes the contracted retired schema", async () => {
  const posture = await assertRuntimeDatabasePosture(client!.db, options);
  expect(posture.retiringFeatureTablesPresent).toEqual({
    subscription: false,
    variableSets: false,
  });
  // Readiness passes with migration 2011's GitHub webhook delivery state
  // still present (and held to its contract, which would otherwise throw).
  expect(posture.tables.some((table) => table.name === "github_webhook_delivery_states")).toBe(
    true,
  );
  // Migration 2153 dropped the tables of the first Knowledge store.
  const names = new Set(posture.tables.map((table) => table.name));
  expect(RETIRING_FEATURE_TABLES.scopedKnowledge.filter((name) => names.has(name))).toEqual([]);
});

realTest(
  "the compatibility binary stays ready after the exact retired tables and receipts disappear",
  async () => {
    // This is a disposable readiness-only probe, NOT the production contract
    // migration. That migration must also replace every surviving SQL caller,
    // reconcile frozen permission snapshots and prove previous-release ancestry.
    const names = Object.values(RETIRING_FEATURE_TABLES).flat();
    await database!.admin.unsafe(
      `DROP TABLE IF EXISTS ${names.map((name) => `"${database!.schema}"."${name}"`).join(", ")} CASCADE`,
    );
    await database!.admin.unsafe(`
    DROP FUNCTION opengeni_private.subscription_provider_cutover_committed(text) CASCADE;
    DROP FUNCTION opengeni_private.subscription_codex_cutover_v1_active() CASCADE;
    DROP FUNCTION opengeni_private.session_variable_set_attachments_protocol_v1_active() CASCADE;
    DROP TABLE IF EXISTS opengeni_private.variable_set_authority_capabilities CASCADE;
    DROP FUNCTION IF EXISTS opengeni_private.variable_set_authority_capability_active(text) CASCADE;
  `);
    for (const signature of RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES.filter(
      (name) =>
        name.includes("variable_set") ||
        RETIRING_SCOPED_KNOWLEDGE_ROUTINES.has(name) ||
        name === "resolve_workspace_codex_subscription_source(uuid, uuid)" ||
        name === "capture_legacy_codex_turn_sources(uuid, uuid)",
    )) {
      await database!.admin.unsafe(
        `DROP FUNCTION IF EXISTS "${database!.schema}".${signature} CASCADE`,
      );
    }
    const posture = await assertRuntimeDatabasePosture(client!.db, options);
    expect(posture.retiringFeatureTablesPresent).toEqual({
      subscription: false,
      variableSets: false,
    });
    expect(posture.subscriptionProviderCutoverReceipts).toEqual([]);
    expect(posture.subscriptionCodexCutoverActivationPresent).toBe(false);
    expect(posture.sessionVariableSetAttachmentsCutoverPresent).toBe(false);
    expect(posture.tables.some((table) => (names as readonly string[]).includes(table.name))).toBe(
      false,
    );
    const [webhookState] = await database!.admin<{ present: boolean }[]>`
      select to_regclass(${`"${database!.schema}".github_webhook_delivery_states`}) is not null
        as present`;
    expect(webhookState!.present).toBe(false);
    // The embedded inspector exits before loading table posture, so its witness
    // must come from pg_catalog, never an empty or RLS-filtered application list.
    const scoped = await assertRuntimeDatabasePosture(client!.db, {
      ...options,
      rlsStrategy: "scoped",
    });
    expect(scoped.retiringFeatureTablesPresent).toEqual({
      subscription: false,
      variableSets: false,
    });
  },
  180_000,
);

realTest("retiring schema does not relax the live vault contract", async () => {
  await database!.admin.unsafe(
    `ALTER TABLE "${database!.schema}".vaults NO FORCE ROW LEVEL SECURITY`,
  );
  try {
    const posture = await inspectRuntimeDatabasePosture(client!.db, options);
    expect(evaluateRuntimeDatabasePosture(posture, options)).toContain(
      "table vaults does not FORCE RLS",
    );
  } finally {
    await database!.admin.unsafe(
      `ALTER TABLE "${database!.schema}".vaults FORCE ROW LEVEL SECURITY`,
    );
  }
});

realTest(
  "role reprovisioning tolerates the retired routine but readiness still requires the full table contract",
  async () => {
    const owned = await acquireOwnerMigratedTestDatabase("retired-variable-set-role-grants");
    if (!owned) throw new Error("Real PostgreSQL is required for retired role grants");
    let runtime: DbClient | null = null;
    try {
      await migrate(owned.ownerUrl);
      const [population] = await owned.admin<{ present: boolean }[]>`
      select exists (select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relname = any(${RETIRING_FEATURE_TABLES.variableSets}::text[])) as present`;
      await owned.admin`drop function if exists scheduled_variable_set_expected_generation_for_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid) restrict`;
      await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
      const appUrl = new URL(owned.ownerUrl);
      appUrl.username = "opengeni_app";
      appUrl.password = owned.appPassword;
      runtime = createDb(appUrl.toString(), { max: 1 });
      if (population!.present) {
        await expect(
          assertRuntimeDatabasePosture(runtime.db, { rlsStrategy: "force" }),
        ).rejects.toThrow("scheduled_variable_set_expected_generation_for_attempt");
      } else {
        await assertRuntimeDatabasePosture(runtime.db, { rlsStrategy: "force" });
      }
      await owned.admin.unsafe(
        `DROP TABLE IF EXISTS ${RETIRING_FEATURE_TABLES.variableSets.join(", ")} CASCADE`,
      );
      for (const signature of RUNTIME_TARGET_SCHEMA_CAPABILITY_ROUTINES.filter((name) =>
        name.includes("variable_set"),
      )) {
        await owned.admin.unsafe(`DROP FUNCTION IF EXISTS ${signature} CASCADE`);
      }
      await owned.admin.unsafe(
        `DROP TABLE ${RETIRING_FEATURE_TABLES.scopedKnowledge.join(", ")} CASCADE`,
      );
      await expect(
        assertRuntimeDatabasePosture(runtime.db, { rlsStrategy: "force" }),
      ).rejects.toThrow("knowledge_source_sync_lock_authority");
      for (const signature of RETIRING_SCOPED_KNOWLEDGE_ROUTINES) {
        await owned.admin.unsafe(`DROP FUNCTION ${signature}`);
      }
      await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
      await assertRuntimeDatabasePosture(runtime.db, { rlsStrategy: "force" });
    } finally {
      await runtime?.close();
      await owned.release();
    }
  },
  180_000,
);
