import postgres from "postgres";
import { assertDatabaseUrl, invalidConnectionSetting } from "@opengeni/config";
import { databaseBootConnectOptions } from "./boot-connect";
import type { RlsStrategy } from "./database";
import { acquireUpgradeLock } from "./migration-upgrade-lock";
import {
  assertRolesFitNewerDatabase,
  MigrationListError,
  newerDatabaseNotice,
  type ProvisionedRole,
  readNewerMigrations,
} from "./newer-database";
import {
  classifyRoleRelationships,
  roleRelationshipsCatalogQuery,
  type RoleRelationshipCatalogRow,
} from "./role-relationships";
import { grantAppRoleIfSchemaExists } from "./provision-roles/app-role";
import { ARTIFACT_CAPABILITY_ROUTINES } from "./provision-roles/capability-routines";
import { retrySharedCatalogConflicts } from "./provision-roles/shared-catalog-conflicts";
import { identifier, literal } from "./provision-roles/sql-text";

export type ProvisionResult = {
  appRole: string | null;
  artifactOutboxDispatcherRole: string | null;
  artifactMaterializerRole: string | null;
  hostExportRole: string | null;
  temporalRole: string | null;
  temporalDatabases: string[];
  schema: string;
  rlsStrategy: RlsStrategy;
};

export type ProvisionRolesOptions = {
  /**
   * The schema Opengeni's tables live in. The app-role GRANTs target this
   * schema + `opengeni_private`. Defaults to `public` (standalone).
   */
  targetSchema?: string;
  /**
   * RLS posture (Step I). `"force"` (default) provisions the non-owner
   * `opengeni_app` login role and GRANTs it table DML in the target schema —
   * the role Opengeni connects as under FORCE-RLS. `"scoped"` SKIPS the app-role
   * provisioning entirely: the embedded host runs Opengeni's queries over a role
   * IT owns/manages (typically the schema owner), so Opengeni neither creates
   * nor grants the `opengeni_app` role. Temporal-role provisioning is unaffected
   * by strategy.
   */
  rlsStrategy?: RlsStrategy;
  appRole?: string;
  appPassword?: string;
  /** Global, EXECUTE-only artifact live-hint dispatcher capability. */
  artifactOutboxDispatcherRole?: string;
  artifactOutboxDispatcherPassword?: string;
  /** Global, EXECUTE-only artifact materialization worker capability. */
  artifactMaterializerRole?: string;
  artifactMaterializerPassword?: string;
  /**
   * Optional cross-workspace projection role. It receives schema USAGE and
   * EXECUTE only on the host-export API; it receives no table privileges.
   * Provision it after the first migration run so the schema exists. The
   * provisioner also registers same-owner default privileges for future
   * host-export functions; shipped migrations preserve existing exporter ACLs
   * when a migration-only upgrade adds a function.
   */
  hostExportRole?: string;
  hostExportPassword?: string;
  temporalRole?: string;
  temporalPassword?: string;
  temporalDatabases?: string[];
};

/**
 * SDK entry point (Step I): provision the Opengeni database roles + grants over
 * a host-supplied admin connection. This is the named, parameterized form of the
 * historical env-driven `provision-roles` script (which still works as a CLI via
 * the `import.meta.main` block at the bottom — it just reads env into these
 * options).
 *
 * STANDALONE (default): `provisionRoles(adminConnection)` with no options →
 * `targetSchema: "public"`, `rlsStrategy: "force"`, reads `opengeni_app` creds
 * from env. Byte-for-byte the historical script behavior.
 *
 * EMBEDDED: `provisionRoles(adminConnection, { targetSchema, rlsStrategy })` lets
 * a host provision the app role over a dedicated schema (force) OR skip the
 * app role entirely and own the connection role itself (scoped).
 */
export async function provisionRoles(
  adminConnection: string,
  options: ProvisionRolesOptions = {},
): Promise<ProvisionResult> {
  const schema = validateIdentifier("targetSchema", options.targetSchema ?? "public");
  const rlsStrategy: RlsStrategy = options.rlsStrategy ?? "force";

  const appRole = validateIdentifier(
    "appRole",
    options.appRole ?? (process.env.OPENGENI_APP_DATABASE_USER?.trim() || "opengeni_app"),
  );
  const appPassword = options.appPassword ?? process.env.OPENGENI_APP_DATABASE_PASSWORD;
  const artifactOutboxDispatcherRole = validateIdentifier(
    "artifactOutboxDispatcherRole",
    options.artifactOutboxDispatcherRole ??
      (process.env.OPENGENI_ARTIFACT_OUTBOX_DATABASE_USER?.trim() ||
        "opengeni_artifact_outbox_dispatcher"),
  );
  const artifactOutboxDispatcherPassword =
    options.artifactOutboxDispatcherPassword ??
    process.env.OPENGENI_ARTIFACT_OUTBOX_DATABASE_PASSWORD;
  const artifactMaterializerRole = validateIdentifier(
    "artifactMaterializerRole",
    options.artifactMaterializerRole ??
      (process.env.OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_USER?.trim() ||
        "opengeni_artifact_materializer"),
  );
  const artifactMaterializerPassword =
    options.artifactMaterializerPassword ??
    process.env.OPENGENI_ARTIFACT_MATERIALIZER_DATABASE_PASSWORD;
  const hostExportRole = validateIdentifier(
    "hostExportRole",
    options.hostExportRole ??
      (process.env.OPENGENI_HOST_EXPORT_DATABASE_USER?.trim() || "opengeni_host_exporter"),
  );
  const hostExportPassword =
    options.hostExportPassword ?? process.env.OPENGENI_HOST_EXPORT_DATABASE_PASSWORD;
  const temporalRole = validateIdentifier(
    "temporalRole",
    options.temporalRole ??
      (process.env.OPENGENI_TEMPORAL_DATABASE_USER?.trim() || "opengeni_temporal"),
  );
  const temporalPassword =
    options.temporalPassword ?? process.env.OPENGENI_TEMPORAL_DATABASE_PASSWORD;
  const temporalDatabases = (
    options.temporalDatabases ??
    commaSeparated(process.env.OPENGENI_TEMPORAL_DATABASES ?? "temporal,temporal_visibility")
  ).map((name) => validateIdentifier("temporalDatabases", name));

  assertDatabaseUrl(adminConnection, "The admin database URL");
  const sql: postgres.Sql = postgres(adminConnection, {
    max: 1,
    ...databaseBootConnectOptions(adminConnection),
    // The lock below lives on this one connection, so never replace it.
    max_lifetime: null,
    onclose: () => void sql.end({ timeout: 0 }),
  });
  try {
    // An upgrade or another provisioning run changes the same grants, and
    // PostgreSQL fails one of two overlapping changes.
    await acquireUpgradeLock(sql, { label: "provision-roles" });
    // Decided under that lock, so a newer release can't upgrade in between.
    const newerMigrations = await readNewerMigrations(
      sql,
      rlsStrategy === "scoped" && options.targetSchema === undefined ? null : schema,
    ).catch((error: unknown) => {
      // A scoped host may provision no role with Opengeni permissions, and then
      // it never had to say where its tables are.
      if (
        error instanceof MigrationListError &&
        rlsStrategy === "scoped" &&
        options.targetSchema === undefined &&
        !artifactOutboxDispatcherPassword &&
        !artifactMaterializerPassword &&
        !hostExportPassword
      ) {
        console.warn(
          `[provision-roles] ${error.problem} A database upgraded by a newer release can't be recognized without it, so no Opengeni permission was changed.`,
        );
        return null;
      }
      throw error;
    });
    const newerDatabase = newerMigrations !== null && newerMigrations.length > 0;
    if (newerMigrations?.length === 0) {
      // Converge PUBLIC drift even for dedicated-only/scoped provisioning. The
      // ordinary app grant below includes these policy predicates; dedicated
      // artifact roles must only receive their explicit entry points.
      await sql.unsafe(`DO $maintenance_predicates$
        DECLARE signature text;
        BEGIN
          FOREACH signature IN ARRAY ARRAY[
            'opengeni_private.maintenance_claim_active(text,text)',
            'opengeni_private.maintenance_title_event_visible(text,uuid)'
          ] LOOP
            IF to_regprocedure(signature) IS NOT NULL THEN
              EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC',signature);
            END IF;
          END LOOP;
        END $maintenance_predicates$;`);
    }
    // FORCE strategy provisions the non-owner app role Opengeni connects as.
    // SCOPED strategy: the host owns the connection role; Opengeni provisions no
    // app role (skipped here), only the optional Temporal role.
    let provisionedAppRole: string | null = null;
    if (rlsStrategy === "force" && !appPassword) {
      throw new Error(
        "OPENGENI_APP_DATABASE_PASSWORD (or appPassword) is required for rlsStrategy 'force'",
      );
    }
    if (newerMigrations !== null && newerMigrations.length > 0) {
      const roles: ProvisionedRole[] = [
        ...(rlsStrategy === "force" ? [{ role: appRole, needs: "app" as const }] : []),
        ...(artifactOutboxDispatcherPassword
          ? [{ role: artifactOutboxDispatcherRole, needs: "outbox" as const }]
          : []),
        ...(artifactMaterializerPassword
          ? [{ role: artifactMaterializerRole, needs: "materializer" as const }]
          : []),
        ...(hostExportPassword ? [{ role: hostExportRole, needs: "hostExport" as const }] : []),
      ];
      for (const { role, needs } of roles) {
        if (needs !== "hostExport") await assertAppRoleSafeToNormalize(sql, role);
      }
      await assertRolesFitNewerDatabase(sql, schema, newerMigrations, roles);
      console.warn(`[provision-roles] ${newerDatabaseNotice(newerMigrations)}`);
    }
    if (rlsStrategy === "force" && appPassword) {
      // Ownership and privilege-bearing role-graph edges cannot be safely
      // guessed away. Refuse to mutate an existing role until an operator has
      // explicitly transferred objects/removed those memberships; role
      // attributes and direct grants, however, are deterministic and are
      // converged below on every run. PostgreSQL 16+'s exact non-runtime-bearing
      // creator-management edge is classified separately.
      await ensureRestrictedAppLoginRole(sql, appRole, appPassword);
      provisionedAppRole = appRole;
    }

    let provisionedArtifactOutboxDispatcherRole: string | null = null;
    if (artifactOutboxDispatcherPassword) {
      await ensureRestrictedAppLoginRole(
        sql,
        artifactOutboxDispatcherRole,
        artifactOutboxDispatcherPassword,
      );
      if (!newerDatabase) {
        await retrySharedCatalogConflicts(() =>
          grantArtifactCapabilityRoleIfSchemaExists(
            sql,
            artifactOutboxDispatcherRole,
            schema,
            "outbox",
          ),
        );
      }
      provisionedArtifactOutboxDispatcherRole = artifactOutboxDispatcherRole;
    }

    let provisionedArtifactMaterializerRole: string | null = null;
    if (artifactMaterializerPassword) {
      await ensureRestrictedAppLoginRole(
        sql,
        artifactMaterializerRole,
        artifactMaterializerPassword,
      );
      if (!newerDatabase) {
        await retrySharedCatalogConflicts(() =>
          grantArtifactCapabilityRoleIfSchemaExists(
            sql,
            artifactMaterializerRole,
            schema,
            "materializer",
          ),
        );
      }
      provisionedArtifactMaterializerRole = artifactMaterializerRole;
    }

    if (temporalPassword) {
      await ensureLoginRole(sql, temporalRole, temporalPassword);
      for (const database of temporalDatabases) {
        await retrySharedCatalogConflicts(() => ensureDatabase(sql, database, temporalRole));
        await grantTemporalRoleInDatabase(adminConnection, database, temporalRole);
      }
    }

    if (hostExportPassword) {
      await ensureLoginRole(sql, hostExportRole, hostExportPassword);
      if (!newerDatabase) {
        await retrySharedCatalogConflicts(() =>
          grantHostExportRoleIfSchemaExists(sql, hostExportRole),
        );
      }
    }

    if (rlsStrategy === "force" && !newerDatabase) {
      await retrySharedCatalogConflicts(() => grantAppRoleIfSchemaExists(sql, appRole, schema));
    }

    return {
      appRole: provisionedAppRole,
      artifactOutboxDispatcherRole: provisionedArtifactOutboxDispatcherRole,
      artifactMaterializerRole: provisionedArtifactMaterializerRole,
      hostExportRole: hostExportPassword ? hostExportRole : null,
      temporalRole: temporalPassword ? temporalRole : null,
      temporalDatabases: temporalPassword ? temporalDatabases : [],
      schema,
      rlsStrategy,
    };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

/**
 * The exporter is intentionally separate from `opengeni_app`: its functions
 * project every workspace into a host-owned sink and therefore cannot be made
 * available to the tenant-scoped application role.
 *
 * Like every login role provisioned here, it receives CONNECT on the current
 * database explicitly: a hardened host may have revoked PostgreSQL's default
 * PUBLIC CONNECT.
 */
async function grantHostExportRoleIfSchemaExists(sql: postgres.Sql, role: string): Promise<void> {
  await sql.unsafe(`
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'opengeni_host_export') THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), ${literal(role)});
    EXECUTE format('GRANT USAGE ON SCHEMA opengeni_host_export TO %I', ${literal(role)});
    EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA opengeni_host_export TO %I', ${literal(role)});
    EXECUTE format('ALTER DEFAULT PRIVILEGES IN SCHEMA opengeni_host_export GRANT EXECUTE ON FUNCTIONS TO %I', ${literal(role)});
  END IF;
END $$;
`);
}

async function grantArtifactCapabilityRoleIfSchemaExists(
  sql: postgres.Sql,
  role: string,
  dataSchema: string,
  capability: keyof typeof ARTIFACT_CAPABILITY_ROUTINES,
): Promise<void> {
  const routineArray = `ARRAY[${ARTIFACT_CAPABILITY_ROUTINES[capability].map(literal).join(", ")}]`;
  await sql.unsafe(`
DO $$
DECLARE routine_signature text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = ${literal(dataSchema)})
    AND EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'opengeni_private')
  THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), ${literal(role)});
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', ${literal(dataSchema)}, ${literal(role)});
    EXECUTE format('GRANT USAGE ON SCHEMA opengeni_private TO %I', ${literal(role)});
    EXECUTE format(
      'REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I FROM %I',
      ${literal(dataSchema)}, ${literal(role)}
    );
    EXECUTE format(
      'REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA %I FROM %I',
      ${literal(dataSchema)}, ${literal(role)}
    );
    EXECUTE format(
      'REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA opengeni_private FROM %I',
      ${literal(role)}
    );
    FOREACH routine_signature IN ARRAY ${routineArray} LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION opengeni_private.%s TO %I',
          routine_signature, ${literal(role)}
        );
      END IF;
    END LOOP;
  END IF;
END $$;
`);
}

// The blocks below have a named tag because a password may contain `$$`, which
// would end a plain one early and leave the rest in the syntax error.
async function ensureLoginRole(sql: postgres.Sql, role: string, password: string): Promise<void> {
  await executeRoleConvergence(
    sql,
    `
DO $opengeni_login_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${literal(role)}) THEN
    EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', ${literal(role)}, ${literal(password)});
  ELSE
    EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', ${literal(role)}, ${literal(password)});
  END IF;
END $opengeni_login_role$;
`,
  );
}

async function ensureRestrictedAppLoginRole(
  sql: postgres.Sql,
  role: string,
  password: string,
): Promise<void> {
  await executeRoleConvergence(
    sql,
    `
DO $opengeni_login_role$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${literal(role)}) THEN
    EXECUTE format(
      'CREATE ROLE %I WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION NOINHERIT PASSWORD %L',
      ${literal(role)},
      ${literal(password)}
    );
  ELSIF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user AND rolsuper) THEN
    EXECUTE format(
      'ALTER ROLE %I WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB NOREPLICATION NOINHERIT PASSWORD %L',
      ${literal(role)},
      ${literal(password)}
    );
  ELSE
    -- PostgreSQL requires elevated attributes merely to name SUPERUSER,
    -- BYPASSRLS, REPLICATION, or CREATEDB in ALTER ROLE, even when setting them
    -- false. The preflight has already proved those protected attributes are
    -- false, so a managed CREATEROLE administrator converges only the
    -- attributes it may change.
    EXECUTE format(
      'ALTER ROLE %I WITH LOGIN NOCREATEROLE NOINHERIT PASSWORD %L',
      ${literal(role)},
      ${literal(password)}
    );
  END IF;
END $opengeni_login_role$;
`,
    () => assertAppRoleSafeToNormalize(sql, role),
  );
}

/**
 * PostgreSQL reports the statement it was running, and the driver attaches it
 * to every failed query, a lost connection included. These statements hold the
 * role's password, so keep only the fields that cannot repeat it.
 */
function withoutStatement(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const { message, code, detail, hint } = error as Partial<postgres.PostgresError>;
  return Object.assign(new Error(message), {
    ...(code ? { code } : {}),
    ...(detail ? { detail } : {}),
    ...(hint ? { hint } : {}),
  });
}

async function executeRoleConvergence(
  sql: postgres.Sql,
  statement: string,
  assertSafe?: () => Promise<void>,
): Promise<void> {
  try {
    await retrySharedCatalogConflicts(async () => {
      // Every attempt, because a conflict can mean the role was just created.
      await assertSafe?.();
      await sql.unsafe(statement);
    });
  } catch (error) {
    throw withoutStatement(error);
  }
}

/**
 * Fail rather than silently revoking role relationships or transferring owned
 * objects. Those operations have effects outside Opengeni's runtime grant
 * contract and require an explicit, audited operator decision.
 */
async function assertAppRoleSafeToNormalize(sql: postgres.Sql, role: string): Promise<void> {
  const exists = await sql<{ exists: boolean }[]>`
    select exists(select 1 from pg_roles where rolname = ${role}) as exists
  `;
  if (!exists[0]?.exists) {
    return;
  }

  const [roleAttributes] = await sql<
    {
      administrator_superuser: boolean;
      app_superuser: boolean;
      app_bypass_rls: boolean;
      app_create_database: boolean;
      app_replication: boolean;
    }[]
  >`
    select
      administrator.rolsuper as administrator_superuser,
      app.rolsuper as app_superuser,
      app.rolbypassrls as app_bypass_rls,
      app.rolcreatedb as app_create_database,
      app.rolreplication as app_replication
    from pg_roles app
    join pg_roles administrator on administrator.rolname = current_user
    where app.rolname = ${role}
  `;
  if (roleAttributes && !roleAttributes.administrator_superuser) {
    const protectedAttributes = [
      roleAttributes.app_superuser ? "SUPERUSER" : null,
      roleAttributes.app_bypass_rls ? "BYPASSRLS" : null,
      roleAttributes.app_create_database ? "CREATEDB" : null,
      roleAttributes.app_replication ? "REPLICATION" : null,
    ].filter((attribute): attribute is string => attribute !== null);
    if (protectedAttributes.length > 0) {
      throw new Error(
        `Refusing to normalize app role ${role}: a non-superuser administrator cannot clear protected attributes (${protectedAttributes.join(", ")})`,
      );
    }
  }

  const relationshipRows = await sql.unsafe<RoleRelationshipCatalogRow[]>(
    roleRelationshipsCatalogQuery("$1"),
    [role],
  );
  const { unsafeRelationships } = classifyRoleRelationships(relationshipRows);
  if (unsafeRelationships.length > 0) {
    throw new Error(
      `Refusing to normalize app role ${role}: remove privilege-bearing role relationships first (${unsafeRelationships.join(", ")})`,
    );
  }

  const ownedObjects = await sql<{ object_name: string }[]>`
    select ('database:' || d.datname)::text as object_name
    from pg_database d
    join pg_roles owner on owner.oid = d.datdba
    where owner.rolname = ${role}
    union all
    select ('schema:' || n.nspname)::text as object_name
    from pg_namespace n
    join pg_roles owner on owner.oid = n.nspowner
    where owner.rolname = ${role}
      and n.nspname <> 'information_schema'
      and n.nspname !~ '^pg_'
    union all
    select ('relation:' || n.nspname || '.' || c.relname)::text as object_name
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    join pg_roles owner on owner.oid = c.relowner
    where owner.rolname = ${role}
      and n.nspname <> 'information_schema'
      and n.nspname !~ '^pg_'
    union all
    select (
      'routine:' || n.nspname || '.' || p.proname || '(' ||
      pg_get_function_identity_arguments(p.oid) || ')'
    )::text as object_name
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    join pg_roles owner on owner.oid = p.proowner
    where owner.rolname = ${role}
      and n.nspname <> 'information_schema'
      and n.nspname !~ '^pg_'
    order by object_name
  `;
  if (ownedObjects.length > 0) {
    throw new Error(
      `Refusing to normalize app role ${role}: transfer owned objects first (${ownedObjects
        .map((row) => row.object_name)
        .join(", ")})`,
    );
  }
}

async function ensureDatabase(sql: postgres.Sql, database: string, owner: string): Promise<void> {
  const existing = await sql<{ exists: boolean }[]>`
    select exists(select 1 from pg_database where datname = ${database}) as exists
  `;
  if (!existing[0]?.exists) {
    await sql.unsafe(`CREATE DATABASE ${identifier(database)} OWNER ${identifier(owner)}`);
  }
  await sql.unsafe(
    `GRANT ALL PRIVILEGES ON DATABASE ${identifier(database)} TO ${identifier(owner)}`,
  );
}

async function grantTemporalRoleInDatabase(
  adminConnection: string,
  database: string,
  role: string,
): Promise<void> {
  const databaseUrl = databaseUrlFor(adminConnection, database);
  const databaseSql = postgres(databaseUrl, { max: 1, ...databaseBootConnectOptions(databaseUrl) });
  try {
    await retrySharedCatalogConflicts(() =>
      databaseSql.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${identifier(role)}`),
    );
  } finally {
    await databaseSql.end();
  }
}

function commaSeparated(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function validateIdentifier(name: string, value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new Error(`${name} contains an invalid Postgres identifier: ${value}`);
  }
  return value;
}

function databaseUrlFor(value: string, database: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // The error `new URL` throws repeats the value, password included.
    throw invalidConnectionSetting(
      "The admin database URL",
      "must name a single host to set up the Temporal databases",
    );
  }
  url.pathname = `/${database}`;
  return url.toString();
}

// CLI form (unchanged behavior): read env into the SDK options and run. This is
// what `bun src/provision-roles.ts` / the `provision-roles` package script
// invokes — standalone byte-for-byte the historical script (public schema,
// force strategy, env-driven creds).
/** Command-line entry. Bundled release images call this explicitly; see
 * scripts/assemble-server-runtime.ts. */
export async function runProvisionRolesCli(): Promise<void> {
  const setting = (
    [
      "OPENGENI_MIGRATIONS_DATABASE_URL",
      "OPENGENI_DATABASE_ADMIN_URL",
      "OPENGENI_DATABASE_URL",
    ] as const
  ).find((name) => process.env[name] !== undefined);
  const adminUrl = setting && process.env[setting];
  if (!adminUrl) {
    throw new Error(
      "OPENGENI_MIGRATIONS_DATABASE_URL, OPENGENI_DATABASE_ADMIN_URL, or OPENGENI_DATABASE_URL is required",
    );
  }
  assertDatabaseUrl(adminUrl, setting);
  const result = await provisionRoles(adminUrl, {
    ...(process.env.OPENGENI_DB_SCHEMA?.trim()
      ? { targetSchema: process.env.OPENGENI_DB_SCHEMA.trim() }
      : {}),
  });
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main) await runProvisionRolesCli();
