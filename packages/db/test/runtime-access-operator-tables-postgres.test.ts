import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, type DbClient } from "../src/database";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import {
  readRuntimeAccessContract,
  runtimeAccessContractDifferences,
} from "../src/runtime-posture/access-contract";
import {
  evaluateRuntimeDatabasePosture,
  missingAccessViolations,
} from "../src/runtime-posture/contract";
import { inspectRuntimeDatabasePosture } from "../src/runtime-posture/inspection";
import { classifyRuntimeDatabasePosture } from "../src/runtime-posture/readiness";

// An installation may keep tables of its own beside ours. The release before the
// runtime access contract accepts such a table by its shape alone; the contract
// asks for a row. The upgrade writes that row, provisioning keeps the rights, and
// what was refused before stays refused.

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const source = join(import.meta.dir, "../drizzle");

/** Tables the release before the contract accepts, and the rows the upgrade gives them. */
const ACCEPTED = [
  { schema: "target", name: "crm_orders", rights: ["SELECT", "INSERT", "UPDATE", "DELETE"] },
  {
    schema: "target",
    name: "crm_invoices",
    rights: ["DELETE"],
    columnRights: { SELECT: ["id", "title"], INSERT: ["title"], UPDATE: ["state", "title"] },
  },
  { schema: "target", name: "Crm Notes", rights: ["SELECT"] },
  {
    schema: "opengeni_private",
    name: "crm_jobs",
    rights: ["SELECT"],
    columnRights: { UPDATE: ["state"] },
  },
] as const;
/** What that release refuses. */
const REFUSED = [
  "crm_unforced",
  "crm_no_policy",
  "crm_truncate",
  "crm_references",
  "crm_parent",
  "crm_child",
  "crm_definer(uuid)",
  // One of our own, which gives the runtime nothing.
  "inbox_settings",
];

/**
 * Earlier releases never granted this one to a role made after its migration. The
 * upgrade changes no rights: it is reported, without stopping the installation,
 * until the roles are provisioned.
 */
const UNGRANTED_ROUTINE = "list_organization_membership_backfill_anchors(uuid, text[])";
const UNGRANTED = [
  `runtime role lacks the declared EXECUTE on routine target.${UNGRANTED_ROUTINE}`,
];

type Installation = {
  owned: OwnerMigratedTestDatabase;
  schema: string;
  role: string;
  client: DbClient;
  provision: () => Promise<unknown>;
  upgrade: () => Promise<unknown>;
};

const directories: string[] = [];
const installations: Installation[] = [];

async function chainBeforeContract(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "opengeni-access-contract-"));
  directories.push(directory);
  const names = (await readdir(source)).filter((name) => name.endsWith(".sql"));
  const contract = names.find((name) => name.endsWith("_runtime_access_contract.sql"))!;
  for (const name of names) {
    if (name < contract) await copyFile(join(source, name), join(directory, name));
  }
  return directory;
}

/** An installation at the release before the contract, with tables of its own. */
async function install(
  label: string,
  schema: string,
  ownRole: boolean,
): Promise<Installation | null> {
  const owned = await acquireOwnerMigratedTestDatabase(label);
  if (!owned) {
    if (requireRealDatabase) throw new Error("the operator tables test needs PostgreSQL");
    return null;
  }
  const role = ownRole ? `${owned.ownerRole}_app`.slice(-63) : "opengeni_app";
  if (schema !== "public") {
    await owned.admin.unsafe(`CREATE SCHEMA ${schema} AUTHORIZATION "${owned.ownerRole}"`);
    await owned.admin.unsafe(`ALTER EXTENSION vector SET SCHEMA ${schema}`);
  }
  const upgrade = (migrationsDirectory?: string) =>
    migrate(owned.ownerUrl, schema, {
      applicationDatabaseRoles: [role],
      ...(migrationsDirectory ? { migrationsDirectory } : {}),
    });
  const provision = () =>
    provisionRoles(owned.adminUrl, {
      targetSchema: schema,
      appRole: role,
      appPassword: owned.appPassword,
      rlsStrategy: "force",
    });
  await upgrade(await chainBeforeContract());
  await provision();
  const appUrl = new URL(owned.adminUrl);
  appUrl.username = role;
  appUrl.password = owned.appPassword;
  const client = createDb(appUrl.toString(), { searchPath: schema, max: 1 });
  const installation = { owned, schema, role, client, provision, upgrade: () => upgrade() };
  installations.push(installation);

  const guarded = (name: string, columns = "id uuid, title text, state text") => `
    CREATE TABLE ${name} (${columns});
    REVOKE ALL ON ${name} FROM PUBLIC, "${role}";
    ALTER TABLE ${name} ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
    CREATE POLICY own_rows ON ${name} USING (true);`;
  await asOwner(
    installation,
    `${guarded("crm_orders")}
    GRANT SELECT, INSERT, UPDATE, DELETE ON crm_orders TO "${role}";
    ${guarded("crm_invoices")}
    GRANT DELETE, SELECT (id, title), INSERT (title), UPDATE (title, state) ON crm_invoices TO "${role}";
    ${guarded('"Crm Notes"')}
    GRANT SELECT ON "Crm Notes" TO "${role}";
    ${guarded("opengeni_private.crm_jobs")}
    GRANT SELECT, UPDATE (state) ON opengeni_private.crm_jobs TO "${role}";
    ${guarded("crm_closed")}
    ${guarded("crm_unforced")}
    ALTER TABLE crm_unforced NO FORCE ROW LEVEL SECURITY;
    GRANT SELECT ON crm_unforced TO "${role}";
    ${guarded("crm_no_policy")}
    DROP POLICY own_rows ON crm_no_policy;
    GRANT SELECT ON crm_no_policy TO "${role}";
    ${guarded("crm_truncate")}
    GRANT SELECT, TRUNCATE ON crm_truncate TO "${role}";
    ${guarded("crm_references")}
    GRANT SELECT, REFERENCES (id) ON crm_references TO "${role}";
    ${guarded("crm_parent")}
    GRANT SELECT ON crm_parent TO "${role}";
    ${guarded("crm_child")}
    ALTER TABLE crm_child INHERIT crm_parent;
    GRANT SELECT ON crm_child TO "${role}";
    CREATE FUNCTION opengeni_private.crm_definer(uuid) RETURNS uuid LANGUAGE sql SECURITY DEFINER
      SET search_path = pg_catalog, pg_temp AS 'SELECT $1';
    REVOKE ALL ON FUNCTION opengeni_private.crm_definer(uuid) FROM PUBLIC;
    GRANT EXECUTE ON FUNCTION opengeni_private.crm_definer(uuid) TO "${role}";
    GRANT SELECT ON opengeni_private.inbox_settings TO "${role}";
    REVOKE EXECUTE ON FUNCTION ${UNGRANTED_ROUTINE} FROM "${role}";`,
  );
  return installation;
}

const asOwner = ({ owned, schema }: Installation, statements: string) =>
  owned.admin.begin((tx) =>
    tx.unsafe(
      `SET LOCAL ROLE "${owned.ownerRole}"; SET LOCAL search_path = ${schema}; ${statements}`,
    ),
  );

/** What a running process makes of it: a fatal finding stops it, a degraded one is reported. */
async function readiness({ client, schema, role }: Installation) {
  const options = { rlsStrategy: "force", targetSchema: schema, expectedRole: role } as const;
  const { fatal, degraded } = classifyRuntimeDatabasePosture(
    await inspectRuntimeDatabasePosture(client.db, options),
    options,
  );
  return { fatal, degraded };
}

async function violations(
  { client, schema, role }: Installation,
  evaluate: typeof missingAccessViolations = evaluateRuntimeDatabasePosture,
): Promise<string[]> {
  const options = { rlsStrategy: "force", targetSchema: schema, expectedRole: role } as const;
  return evaluate(await inspectRuntimeDatabasePosture(client.db, options), options);
}

/** Every right granted to the runtime role on the installation's own tables. */
async function granted({ owned, role }: Installation): Promise<string[]> {
  const held = await owned.admin<{ right: string }[]>`
    SELECT c.relname || ' ' || a.privilege_type AS right
    FROM pg_class c, aclexplode(c.relacl) a
    WHERE c.relname ILIKE 'crm%' AND a.grantee = ${role}::regrole
    UNION ALL
    SELECT c.relname || ' ' || a.privilege_type || ' ' || att.attname
    FROM pg_class c JOIN pg_attribute att ON att.attrelid = c.oid, aclexplode(att.attacl) a
    WHERE c.relname ILIKE 'crm%' AND a.grantee = ${role}::regrole
    ORDER BY 1`;
  return held.map(({ right }) => right);
}

async function rows({ owned }: Installation) {
  return Array.from(
    await owned.admin`
      SELECT object_schema AS schema, object_name AS name, rights,
        column_rights AS "columnRights", declared_by AS "declaredBy"
      FROM opengeni_private.runtime_access_contract
      WHERE object_name ILIKE 'crm%' OR declared_by = 'operator'
      ORDER BY object_name`,
    (row) => ({ ...row }),
  );
}

const operatorRows = ACCEPTED.map((table) => ({
  schema: table.schema,
  name: table.name,
  rights: [...table.rights],
  columnRights: "columnRights" in table ? table.columnRights : {},
  declaredBy: "operator",
}));
const byName = (left: { name?: string }, right: { name?: string }) =>
  left.name! < right.name! ? -1 : 1;

beforeAll(async () => {
  await install("access-operator-public", "public", false);
  await install("access-operator-own", "og_data", true);
}, 600_000);

afterAll(async () => {
  for (const { client, owned, role } of installations) {
    await client.close();
    if (role !== "opengeni_app")
      await owned.admin.unsafe(`DROP OWNED BY "${role}"; DROP ROLE "${role}"`);
    await owned.release();
  }
  for (const directory of directories) await rm(directory, { recursive: true, force: true });
}, 180_000);

describe.each([
  ["public and opengeni_app", 0],
  ["a schema and a role of its own", 1],
] as const)("an installation with %s", (_label, index) => {
  test("stays as ready as it was through the upgrade, and provisioning keeps its rights", async () => {
    const installation = installations[index];
    if (!installation) return;
    const { client, schema, owned, role } = installation;
    const before = await granted(installation);
    expect(before).toContain("crm_invoices UPDATE title");

    await installation.upgrade();
    expect((await rows(installation)).sort(byName)).toEqual([...operatorRows].sort(byName));
    expect(await granted(installation)).toEqual(before);
    // Refused before the upgrade, refused after it, and nothing else.
    const refused = await violations(installation);
    expect(refused.filter((entry) => !REFUSED.some((name) => entry.includes(name)))).toEqual(
      UNGRANTED,
    );
    for (const name of REFUSED)
      expect(refused.filter((violation) => violation.includes(name))).not.toEqual([]);

    await asOwner(
      installation,
      `DROP TABLE crm_unforced, crm_no_policy, crm_truncate, crm_references, crm_child, crm_parent;
       DROP FUNCTION opengeni_private.crm_definer(uuid);
       REVOKE SELECT ON opengeni_private.inbox_settings FROM "${role}";`,
    );
    expect(await violations(installation)).toEqual(UNGRANTED);
    expect(await violations(installation, missingAccessViolations)).toEqual(UNGRANTED);

    // Provisioning takes the rights on every table away first; the declared ones come back.
    const kept = await granted(installation);
    for (let run = 0; run < 2; run += 1) {
      await installation.provision();
      expect(await granted(installation)).toEqual(kept);
      expect(await rows(installation)).toHaveLength(ACCEPTED.length);
      expect(await violations(installation)).toEqual([]);
    }
    expect(
      runtimeAccessContractDifferences(
        await inspectRuntimeDatabasePosture(client.db, {
          rlsStrategy: "force",
          targetSchema: schema,
        }),
        await readRuntimeAccessContract(client.db),
        schema,
      ),
    ).toEqual([]);

    // Some declared rights that go missing stop nothing, and provisioning brings them back.
    await owned.admin.unsafe(
      `REVOKE UPDATE (title), DELETE ON ${schema}.crm_invoices FROM "${role}";
       REVOKE DELETE ON ${schema}.crm_orders FROM "${role}";`,
    );
    const missing = [
      "runtime role lacks the declared DELETE on table target.crm_invoices",
      "runtime role lacks the declared UPDATE (title) on table target.crm_invoices",
      "runtime role lacks the declared DELETE on table target.crm_orders",
    ];
    expect(await readiness(installation)).toEqual({ fatal: [], degraded: missing });
    expect(await violations(installation)).toEqual(missing);
    await installation.provision();
    expect(await violations(installation)).toEqual([]);
    // A column that is gone is not missing, and neither is a table.
    await asOwner(installation, "ALTER TABLE crm_invoices DROP COLUMN title");
    expect(await readiness(installation)).toEqual({ fatal: [], degraded: [] });
    await installation.provision();
    await asOwner(installation, "DROP TABLE crm_orders");
    expect(await readiness(installation)).toEqual({ fatal: [], degraded: [] });
    await installation.provision();

    // Another table of that name stays closed while anything of its shape is missing.
    for (const unguarded of [
      `CREATE TABLE crm_orders (id uuid);
       ALTER TABLE crm_orders ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;`,
      `CREATE TABLE crm_base (id uuid); ALTER TABLE crm_orders INHERIT crm_base;
       CREATE POLICY own_rows ON crm_orders USING (true);`,
      `ALTER TABLE crm_orders NO INHERIT crm_base, NO FORCE ROW LEVEL SECURITY;
       DROP TABLE crm_base;`,
      "ALTER TABLE crm_orders DISABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;",
    ]) {
      await asOwner(installation, unguarded);
      await installation.provision();
      expect({
        unguarded,
        rights: (await granted(installation)).filter((right) => right.startsWith("crm_orders")),
      }).toEqual({ unguarded, rights: [] });
    }
    expect(await readiness(installation)).toEqual({
      fatal: [],
      degraded: ["DELETE", "INSERT", "SELECT", "UPDATE"].map(
        (right) =>
          `runtime role lacks the declared ${right} on table target.crm_orders; provisioning grants it once the table has forced row security, a policy and no parent or child`,
      ),
    });
    await asOwner(installation, "ALTER TABLE crm_orders ENABLE ROW LEVEL SECURITY");
    await installation.provision();
    expect(await readiness(installation)).toEqual({ fatal: [], degraded: [] });
    expect(
      (await granted(installation)).filter((right) => right.startsWith("crm_orders")),
    ).toHaveLength(4);

    // The upgrade did this once: a table added later must be declared.
    const later = `
      CREATE TABLE crm_later (id uuid, title text);
      ALTER TABLE crm_later ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;
      CREATE POLICY own_rows ON crm_later USING (true);
      REVOKE ALL ON crm_later FROM PUBLIC, "${role}";
      GRANT SELECT ON crm_later TO "${role}";`;
    await asOwner(installation, later);
    expect(await violations(installation)).toContain(
      "table crm_later grants excess runtime privileges: SELECT",
    );
    await asOwner(
      installation,
      `SELECT set_config('opengeni.migration_application_roles', '["${role}"]', true);
       SELECT opengeni_private.declare_runtime_access(
         'table', 'crm_later', '{SELECT}', '{"UPDATE": ["title"]}');`,
    );
    expect(await violations(installation)).toEqual([]);
    expect((await granted(installation)).filter((right) => right.startsWith("crm_later"))).toEqual([
      "crm_later SELECT",
      "crm_later UPDATE title",
    ]);
  }, 600_000);
});
