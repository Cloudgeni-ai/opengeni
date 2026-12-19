import postgres from "postgres";
import { databaseBootConnectOptions } from "./boot-connect";
import { orchestratorJobsSchema } from "./orchestrator-jobs";
import type { RlsStrategy } from "./database";
import {
  DEFERRED_RUNTIME_PRIVATE_ROUTINES,
  RUNTIME_FULL_DML_TABLES,
  RUNTIME_READ_INSERT_TABLES,
  RUNTIME_READ_INSERT_UPDATE_TABLES,
  RUNTIME_READ_ONLY_TABLES,
  RUNTIME_READ_UPDATE_DELETE_TABLES,
  RUNTIME_UPDATE_COLUMNS,
  RUNTIME_READ_UPDATE_TABLES,
  SUBSCRIPTION_CUTOVER_READ_ONLY_TABLES,
  VAULT_RUNTIME_ROUTINES,
  VAULT_TABLES,
  WORK_CLAIM_CAPABILITY_ROUTINES,
  SUBSCRIPTION_SNAPSHOT_VALIDATOR_ROUTINES,
  SUBSCRIPTION_CODEX_TWIN_PRIVATE_ROUTINES,
  SUBSCRIPTION_RETIRED_ROUTINES,
  SUBSCRIPTION_RENAMED_ROUTINES,
  SUBSCRIPTION_PLAN_RUNTIME_ROUTINES,
  BILLING_SUBSCRIPTION_OPERATION_ROUTINES,
  MAINTENANCE_PROBE_OWNER_ROUTINES,
} from "./runtime-posture";
import {
  classifyRoleRelationships,
  roleRelationshipsCatalogQuery,
  type RoleRelationshipCatalogRow,
} from "./role-relationships";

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

  const sql = postgres(adminConnection, { max: 1, ...databaseBootConnectOptions(adminConnection) });
  try {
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
    // FORCE strategy provisions the non-owner app role Opengeni connects as.
    // SCOPED strategy: the host owns the connection role; Opengeni provisions no
    // app role (skipped here), only the optional Temporal role.
    let provisionedAppRole: string | null = null;
    if (rlsStrategy === "force") {
      if (!appPassword) {
        throw new Error(
          "OPENGENI_APP_DATABASE_PASSWORD (or appPassword) is required for rlsStrategy 'force'",
        );
      }
      // Ownership and privilege-bearing role-graph edges cannot be safely
      // guessed away. Refuse to mutate an existing role until an operator has
      // explicitly transferred objects/removed those memberships; role
      // attributes and direct grants, however, are deterministic and are
      // converged below on every run. PostgreSQL 16+'s exact non-runtime-bearing
      // creator-management edge is classified separately.
      await assertAppRoleSafeToNormalize(sql, appRole);
      await ensureRestrictedAppLoginRole(sql, appRole, appPassword);
      provisionedAppRole = appRole;
    }

    let provisionedArtifactOutboxDispatcherRole: string | null = null;
    if (artifactOutboxDispatcherPassword) {
      await assertAppRoleSafeToNormalize(sql, artifactOutboxDispatcherRole);
      await ensureRestrictedAppLoginRole(
        sql,
        artifactOutboxDispatcherRole,
        artifactOutboxDispatcherPassword,
      );
      await grantArtifactCapabilityRoleIfSchemaExists(
        sql,
        artifactOutboxDispatcherRole,
        schema,
        "outbox",
      );
      provisionedArtifactOutboxDispatcherRole = artifactOutboxDispatcherRole;
    }

    let provisionedArtifactMaterializerRole: string | null = null;
    if (artifactMaterializerPassword) {
      await assertAppRoleSafeToNormalize(sql, artifactMaterializerRole);
      await ensureRestrictedAppLoginRole(
        sql,
        artifactMaterializerRole,
        artifactMaterializerPassword,
      );
      await grantArtifactCapabilityRoleIfSchemaExists(
        sql,
        artifactMaterializerRole,
        schema,
        "materializer",
      );
      provisionedArtifactMaterializerRole = artifactMaterializerRole;
    }

    if (temporalPassword) {
      await ensureLoginRole(sql, temporalRole, temporalPassword);
      for (const database of temporalDatabases) {
        await ensureDatabase(sql, database, temporalRole);
        await grantTemporalRoleInDatabase(adminConnection, database, temporalRole);
      }
    }

    if (hostExportPassword) {
      await ensureLoginRole(sql, hostExportRole, hostExportPassword);
      await grantHostExportRoleIfSchemaExists(sql, hostExportRole);
    }

    if (rlsStrategy === "force") {
      await grantAppRoleIfSchemaExists(sql, appRole, schema);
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
    await sql.end();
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
  capability: "outbox" | "materializer",
): Promise<void> {
  const routines =
    capability === "outbox"
      ? [
          "claim_editable_artifact_live_outbox(text,integer,integer,name)",
          "mark_editable_artifact_live_outbox_published(text,text,integer,name)",
          "renew_editable_artifact_live_outbox(text,text,integer,integer,name)",
          "retry_editable_artifact_live_outbox(text,text,integer,integer,text,name)",
          "dead_letter_editable_artifact_live_outbox(text,text,integer,text,name)",
          "release_editable_artifact_live_outbox(text,text,integer,name)",
        ]
      : [
          "claim_editable_artifact_materializations(text,integer,integer,name)",
          "claim_editable_artifact_conversions(text,integer,integer,name)",
          "renew_editable_artifact_materialization(uuid,uuid,text,text,text,integer,integer,name)",
          "succeed_editable_artifact_materialization(uuid,uuid,text,text,text,integer,text,text,text,bigint,text,text,timestamp with time zone,name)",
          "fail_editable_artifact_materialization(uuid,uuid,text,text,text,integer,text,name)",
        ];
  const routineArray = `ARRAY[${routines.map(literal).join(", ")}]`;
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

async function ensureLoginRole(sql: postgres.Sql, role: string, password: string): Promise<void> {
  await executeRoleConvergence(
    sql,
    `
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${literal(role)}) THEN
    EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', ${literal(role)}, ${literal(password)});
  ELSE
    EXECUTE format('ALTER ROLE %I LOGIN PASSWORD %L', ${literal(role)}, ${literal(password)});
  END IF;
END $$;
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
DO $$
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
END $$;
`,
  );
}

const ROLE_CONVERGENCE_MAX_ATTEMPTS = 20;

function isRetryableConcurrentRoleMutation(error: unknown): boolean {
  const details = error as {
    code?: unknown;
    message?: unknown;
    routine?: unknown;
  };
  return (
    (details.code === "XX000" &&
      details.message === "tuple concurrently updated" &&
      details.routine === "simple_heap_update") ||
    (details.code === "42710" &&
      typeof details.message === "string" &&
      /^role ".+" already exists$/u.test(details.message))
  );
}

async function executeRoleConvergence(sql: postgres.Sql, statement: string): Promise<void> {
  // Roles live in a cluster-global catalog. Two otherwise independent
  // databases can therefore race an identical CREATE/ALTER during parallel
  // deployment or test setup. PostgreSQL exposes no cross-database advisory
  // lock, so retry only its exact concurrent-catalog outcomes and keep every
  // other provisioning failure immediate.
  for (let attempt = 1; attempt <= ROLE_CONVERGENCE_MAX_ATTEMPTS; attempt += 1) {
    try {
      await sql.unsafe(statement);
      return;
    } catch (error) {
      if (!isRetryableConcurrentRoleMutation(error) || attempt === ROLE_CONVERGENCE_MAX_ATTEMPTS) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(25 * attempt, 250)));
    }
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
    await databaseSql.unsafe(`GRANT USAGE, CREATE ON SCHEMA public TO ${identifier(role)}`);
  } finally {
    await databaseSql.end();
  }
}

/**
 * Grant the app role table DML in the Opengeni data schema + EXECUTE on the
 * `opengeni_private` helper functions. Schema-parameterized (Step I): standalone
 * passes `public`; embedded passes the dedicated schema. The grants are guarded
 * on schema existence so provisioning before migrate is a safe no-op. CONNECT
 * on the current database is granted explicitly rather than inherited from
 * PUBLIC, which a hardened host may have revoked.
 */
async function grantAppRoleIfSchemaExists(
  sql: postgres.Sql,
  role: string,
  schema: string,
): Promise<void> {
  const runtimeFullDmlTables = `ARRAY[${RUNTIME_FULL_DML_TABLES.map(literal).join(", ")}]`;
  const runtimeReadOnlyTables = `ARRAY[${RUNTIME_READ_ONLY_TABLES.map(literal).join(", ")}]`;
  const runtimeReadUpdateTables = `ARRAY[${RUNTIME_READ_UPDATE_TABLES.map(literal).join(", ")}]`;
  const runtimeReadUpdateDeleteTables = `ARRAY[${RUNTIME_READ_UPDATE_DELETE_TABLES.map(literal).join(", ")}]`;
  // table -> "(column, …)" for a column-limited UPDATE; absent means the whole table.
  const runtimeUpdateColumns = `${literal(
    JSON.stringify(
      Object.fromEntries(
        Object.entries(RUNTIME_UPDATE_COLUMNS).map(([table, columns]) => [
          table,
          `(${columns.map(identifier).join(", ")})`,
        ]),
      ),
    ),
  )}::jsonb`;
  const runtimeReadInsertTables = `ARRAY[${RUNTIME_READ_INSERT_TABLES.map(literal).join(", ")}]`;
  const runtimeReadInsertUpdateTables = `ARRAY[${RUNTIME_READ_INSERT_UPDATE_TABLES.map(literal).join(", ")}]`;
  // (provider, table) pairs: read-only once the provider's cutover receipt exists.
  const cutoverReadOnlyTables = `ARRAY[${Object.entries(SUBSCRIPTION_CUTOVER_READ_ONLY_TABLES)
    .flatMap(([provider, tables]) =>
      tables.map((table) => `ARRAY[${literal(provider)}, ${literal(table)}]`),
    )
    .join(", ")}]::text[][]`;
  const workClaimCapabilityRoutines = `ARRAY[${WORK_CLAIM_CAPABILITY_ROUTINES.map(literal).join(", ")}]`;
  // Provisioning may run before retirement. Keep the old owner-only ACLs
  // through the same atomic DO statement as the schema-wide EXECUTE grant;
  // a later readiness failure cannot undo a committed privilege exposure.
  // Derive the signatures from the retirement inventory, not a second list
  // of dead names. After retirement these conditional revokes are no-ops.
  const twins = new Set<string>(SUBSCRIPTION_CODEX_TWIN_PRIVATE_ROUTINES);
  const retiringOwnerOnlyRoutines = `ARRAY[${[
    ...SUBSCRIPTION_RETIRED_ROUTINES.filter(
      ({ schema: home, signature }) =>
        home !== "target" && !twins.has(signature) && !signature.endsWith("()"),
    ).map(({ schema: home, signature }) => `${home}.${signature}`),
    ...SUBSCRIPTION_RENAMED_ROUTINES.map(({ schema: home, from }) => `${home}.${from}`),
  ]
    .map(literal)
    .join(", ")}]::text[]`;
  const organizationMembershipLifecycleRoutines = `ARRAY[${[
    "maintain_usage_allowances(integer,integer)",
    "usage_allowance_command(jsonb)",
    // Per-task usage limits: the runtime's only two entry points.
    "maintain_session_usage_limits(integer,integer)",
    "session_usage_limit_command(jsonb)",
    "ensure_external_identity(uuid,text,text)",
    "lookup_external_identity(uuid,text,text,text)",
    "prepare_external_workspace_membership_operation(jsonb)",
    "record_external_workspace_membership_operation(jsonb,jsonb)",
    "get_external_identity_link_reference(uuid,uuid,text)",
    "get_external_identity_link_inventory_references(uuid,uuid[])",
    "list_self_organization_memberships(text)",
    "list_self_organization_invitations(text)",
    "list_self_organization_invitations(text,uuid,integer)",
    "get_self_organization_invitation(text,uuid)",
    "list_organization_members(uuid,text)",
    "list_organization_administration_members(uuid,text)",
    "list_organization_invitations(uuid,text,uuid,integer)",
    "get_organization_administration_overview(uuid,text)",
    "get_workspace_kind(uuid,uuid)",
    "resolve_workspace_codex_subscription_source(uuid,uuid)",
    "capture_legacy_codex_turn_sources(uuid,uuid)",
    "list_organization_workspace_ids(uuid)",
    "list_organization_codex_workspace_ids(uuid)",
    "list_organization_subscription_workspace_ids(uuid)",
    "organization_workspace_command(jsonb)",
    "authorize_organization_shared_workspace_administration(uuid,uuid,text)",
    "resolve_organization_workspace_removal_subject(uuid,text,uuid)",
    "prepare_organization_workspace_member_removal(jsonb)",
    "record_organization_workspace_member_removal(jsonb,uuid,uuid)",
    "create_additional_managed_organization(text,text,text,text,uuid)",
    "create_managed_organization(text,text,text,uuid)",
    "assert_organization_shared_workspace_administrator(uuid,uuid,text)",
    // A workspace's own Who has access page (list who can be added, add,
    // change a role): migrate-then-provision installations need these too.
    "assert_workspace_member_management_candidate(uuid,uuid,text,text)",
    "list_workspace_member_management_candidates(uuid,uuid,text)",
    "open_organization_shared_workspace_administration_capability(uuid,uuid,text)",
    "close_organization_shared_workspace_administration_capability(uuid)",
    "create_organization_shared_workspace(uuid,text,text,text,text,uuid)",
    "upsert_organization_shared_workspace_member(uuid,uuid,text,uuid,text,text,jsonb,boolean)",
    "update_organization_name(uuid,text,text,timestamptz,uuid)",
    "create_organization_invitation_v2(jsonb)",
    "bind_pending_organization_invitations_for_verified_email(text,text)",
    "has_pending_organization_invitation_for_subject(text)",
    "accept_organization_invitation_v2(jsonb)",
    "complete_self_service_organization_setup(jsonb)",
    "ensure_organization_user_setup_intent(jsonb)",
    "claim_organization_user_setup_delivery(jsonb)",
    "claim_organization_user_setup_delivery_v2(jsonb)",
    "prepare_organization_user_setup_delivery(jsonb)",
    "prepare_organization_user_setup_delivery_v2(jsonb)",
    "settle_organization_user_setup_delivery(jsonb)",
    "preview_organization_user_setup(text)",
    "get_organization_invitation_for_administration(uuid,text,uuid)",
    "preflight_organization_user_setup(text)",
    "complete_organization_user_setup(jsonb)",
    "organization_membership_command(jsonb)",
    "prepare_organization_membership_protocol_settlements(jsonb)",
    "assert_active_managed_human_organization_membership(uuid,text)",
    "resolve_workspace_writer_grant_identity(uuid,text)",
    "lock_live_native_original_origin_v2(jsonb)",
    "modal_native_origin_member_read_active(uuid,text)",
    "prepare_workspace_membership_removal_settlements(jsonb)",
    "workspace_membership_removal_command(jsonb)",
    "get_organization_retention_policy(uuid,text)",
    "preview_organization_retention_deletions(uuid,integer)",
    "claim_organization_retention_deletion(uuid,uuid,uuid[])",
    "list_organization_retention_deletion_objects(uuid,uuid,uuid,text,integer)",
    "record_organization_retention_object_deleted(uuid,uuid,uuid,text,text,text,text)",
    "fail_organization_retention_deletion(uuid,uuid,uuid,text)",
    "finalize_organization_retention_deletion(uuid,uuid,uuid,text)",
    "complete_organization_retention_deletion(uuid,uuid,uuid,text)",
  ]
    .map(literal)
    .join(", ")}]`;
  const managedAuthSessionSetRoutines = `ARRAY[${[
    "assert_managed_sign_in_recovery(text,text,uuid,jsonb)",
    "replay_managed_sign_in_method(text,text,jsonb)",
    "mutate_managed_passkey(text,text,jsonb)",
    "claim_managed_sign_in_notification(uuid,text,text,integer)",
    "settle_managed_sign_in_notification(uuid,uuid,text)",
    "get_canonical_human_exact_login_binding(text,text)",
    "managed_auth_session_set_authority_state(text)",
    "managed_auth_session_set_snapshot(text,text,boolean,boolean,boolean)",
    "managed_auth_session_set_bootstrap(text,text,text,text,uuid,text,bigint,bigint)",
    "managed_auth_session_set_begin_transaction(text,text,text,uuid,text,bigint,uuid,bigint,text,text,uuid,uuid,text,timestamp with time zone)",
    "managed_auth_session_set_complete_transaction(text,text,uuid,text,bigint,bigint,uuid,text,text,text)",
    "managed_auth_session_set_mutate(text,text,uuid,text,bigint,bigint,text,uuid,uuid,uuid,text,text)",
    "managed_auth_actor_mutation_fence(text,bigint,uuid)",
    "managed_auth_actor_mutation_lease_acquire(text,bigint,uuid,integer)",
    "managed_auth_actor_mutation_lease_release(text,uuid)",
    "managed_auth_actor_mutation_lease_validate(text,bigint,uuid)",
    "managed_auth_adopted_session_snapshot(text)",
    "managed_auth_isolated_session_reap(integer)",
    "managed_auth_expired_session_set_reap(integer)",
    "managed_auth_session_set_operation_receipt(text,uuid,text,text)",
  ]
    .map(literal)
    .join(", ")}]`;
  const organizationRecoveryRoutines = `ARRAY[${[
    "get_organization_recovery_overview(uuid,text,jsonb,text,text)",
    "organization_recovery_command(jsonb)",
  ]
    .map(literal)
    .join(", ")}]`;
  await sql.unsafe(`
DO $$
DECLARE
  owner_role text := current_user;
  runtime_table text;
  cutover_pair text[];
  cutover_committed boolean;
  spend_fold_granted boolean := false;
  routine_signature text;
BEGIN
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM %I', current_database(), ${literal(role)});
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = ${literal(schema)}) THEN
    EXECUTE format('GRANT CONNECT ON DATABASE %I TO %I', current_database(), ${literal(role)});
    IF to_regprocedure(format('%I.mcp_operation_command(jsonb,text,jsonb)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.mcp_operation_command(jsonb,text,jsonb) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.mcp_operation_command(jsonb,text,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
    END IF;
    EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', ${literal(schema)}, ${literal(role)});
    EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM %I', ${literal(schema)}, ${literal(role)});
    EXECUTE format('REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA %I FROM %I', ${literal(schema)}, ${literal(role)});
    FOREACH runtime_table IN ARRAY ${runtimeFullDmlTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH runtime_table IN ARRAY ${runtimeReadOnlyTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH runtime_table IN ARRAY ${runtimeReadUpdateTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT, UPDATE ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH runtime_table IN ARRAY ${runtimeReadUpdateDeleteTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT, DELETE ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
        EXECUTE format(
          'GRANT UPDATE %s ON TABLE %I.%I TO %I',
          coalesce(${runtimeUpdateColumns} ->> runtime_table, ''),
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH runtime_table IN ARRAY ${runtimeReadInsertTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT, INSERT ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH runtime_table IN ARRAY ${runtimeReadInsertUpdateTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, runtime_table)) IS NOT NULL THEN
        EXECUTE format(
          'GRANT SELECT, INSERT, UPDATE ON TABLE %I.%I TO %I',
          ${literal(schema)},
          runtime_table,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    -- A provider's legacy subscription tables: full DML for an older binary
    -- until its drained cutover receipt exists, then read-only forensics.
    FOREACH cutover_pair SLICE 1 IN ARRAY ${cutoverReadOnlyTables} LOOP
      IF to_regclass(format('%I.%I', ${literal(schema)}, cutover_pair[2])) IS NOT NULL THEN
        -- Dynamic, so a database before 0712 (no receipt reader) plans this block.
        cutover_committed := false;
        IF to_regprocedure('opengeni_private.subscription_provider_cutover_committed(text)') IS NOT NULL THEN
          EXECUTE 'SELECT opengeni_private.subscription_provider_cutover_committed($1)'
            INTO cutover_committed USING cutover_pair[1];
        END IF;
        EXECUTE format(
          CASE WHEN coalesce(cutover_committed, false)
            THEN 'GRANT SELECT ON TABLE %I.%I TO %I'
            ELSE 'GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE %I.%I TO %I' END,
          ${literal(schema)},
          cutover_pair[2],
          ${literal(role)}
        );
      END IF;
    END LOOP;
    -- Migration 0301 creates this target-schema capability before
    -- opengeni_app exists on a fresh migrate-then-provision installation. Its
    -- policy is evaluated for ordinary session-list snapshot writes, so the
    -- runtime role must be able to execute the predicate even when no
    -- visibility-transition capability is active. Re-converge the exact ACL
    -- here and keep PUBLIC revoked.
    IF to_regprocedure(
      format('%I.session_visibility_lifecycle_capability_held()', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_visibility_lifecycle_capability_held() FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_visibility_lifecycle_capability_held() TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.usage_allowance_command(jsonb)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.usage_allowance_capability_active(uuid,uuid) TO PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.usage_allowance_period(jsonb,timestamptz), %I.count_workspace_allowance_debit() FROM %I', ${literal(schema)}, ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.capture_usage_allowance_attribution() FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.validate_usage_allowance_config(jsonb), %I.validate_usage_allowance_rule(jsonb), %I.emit_usage_allowance_notifications(uuid,uuid,jsonb,text,timestamptz,text) FROM %I', ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.capture_usage_allowance_period(uuid,uuid,jsonb,timestamptz) FROM %I',${literal(schema)},${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.usage_allowance_members(uuid,uuid), %I.usage_allowance_effective_period(uuid,jsonb,timestamptz) FROM %I',${literal(schema)},${literal(schema)},${literal(role)});
      IF to_regprocedure(format('%I.reverse_video_allowance_refund()', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.reverse_video_allowance_refund() FROM %I', ${literal(schema)}, ${literal(role)});
      END IF;
      IF to_regprocedure(format('%I.count_unbilled_model_allowance_debit()', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.count_unbilled_model_allowance_debit() FROM %I', ${literal(schema)}, ${literal(role)});
      END IF;
      IF to_regprocedure(format('%I.count_unbilled_allowance_usage(uuid,uuid,text,bigint,text)', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.count_unbilled_allowance_usage(uuid,uuid,text,bigint,text) FROM %I', ${literal(schema)}, ${literal(role)});
      END IF;
      FOREACH runtime_table IN ARRAY ARRAY['workspace_usage_allowances','workspace_member_allowances',
        'workspace_allowance_grants','workspace_allowance_counters','workspace_allowance_notifications','workspace_allowance_periods',
        'workspace_video_allowance_allocations','usage_allowance_attribution_receipts',
        'workspace_allowance_clear_receipts']
      LOOP
        EXECUTE format('REVOKE ALL ON TABLE opengeni_private.%I FROM %I',runtime_table,${literal(role)});
        EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.%I FROM %I',
          (SELECT string_agg(quote_ident(attname),',') FROM pg_attribute
            WHERE attrelid=format('opengeni_private.%I',runtime_table)::regclass
              AND attnum>0 AND NOT attisdropped),runtime_table,${literal(role)});
      END LOOP;
    END IF;
    -- Per-task usage limits: only the command/maintenance entry
    -- points are runtime-callable; helpers and private tables stay owner-only.
    IF to_regprocedure(format('%I.session_usage_limit_command(jsonb)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.session_usage_limit_capability_active(uuid,uuid) TO PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.session_usage_limit_state(jsonb,boolean), %I.session_usage_limit_apply_receipt(uuid,uuid,uuid,text,uuid,uuid,bigint,text,text,text), %I.session_usage_limit_import_page(uuid,uuid,uuid,integer), %I.session_usage_limit_import_step(uuid,uuid,uuid,integer), %I.session_usage_limit_meter_amount(numeric,text,numeric,numeric), %I.session_usage_limit_event_amount(jsonb), %I.seed_session_usage_limit_root(), %I.meter_session_usage_limit_event() FROM %I',
        ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(role)});
      FOREACH runtime_table IN ARRAY ARRAY['session_usage_limit_roots','session_usage_limit_receipts',
        'session_usage_limit_config_receipts','session_usage_limit_capabilities']
      LOOP
        EXECUTE format('REVOKE ALL ON TABLE opengeni_private.%I FROM %I',runtime_table,${literal(role)});
        EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.%I FROM %I',
          (SELECT string_agg(quote_ident(attname),',') FROM pg_attribute
            WHERE attrelid=format('opengeni_private.%I',runtime_table)::regclass
              AND attnum>0 AND NOT attisdropped),runtime_table,${literal(role)});
      END LOOP;
    END IF;
    -- Migration 1566's Heedeo signup scoring: the runtime reads the mode and
    -- appends verdicts (deleting only expired ones under the table's policy).
    -- The migration grants this to roles that already exist; converge it for
    -- roles provisioned after it.
    IF to_regclass('opengeni_private.signup_heedeo_mode_revisions') IS NOT NULL THEN
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.signup_heedeo_mode_revisions TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.signup_heedeo_evaluations') IS NOT NULL THEN
      EXECUTE format('GRANT INSERT, DELETE ON TABLE opengeni_private.signup_heedeo_evaluations TO %I', ${literal(role)});
    END IF;
    -- Migration 1740's farm signals: a changed schedule or model connection
    -- clears its own organization's evaluation stamp (account-scoped RLS).
    IF to_regclass('opengeni_private.farm_signal_evaluations') IS NOT NULL THEN
      EXECUTE format('GRANT SELECT, DELETE ON TABLE opengeni_private.farm_signal_evaluations TO %I', ${literal(role)});
    END IF;
    -- Migration 0300's tenancy backfill ledger seam has the same shape: its
    -- own conditional GRANT block is skipped whenever opengeni_app does not
    -- yet exist, and these three live in the data schema rather than
    -- opengeni_private, so the blanket sweep above never reaches them.
    -- Re-converge them here so migrate-then-provision matches the reverse
    -- order; without this the "only write path" seam is unreachable on a
    -- green-field database.
    FOR routine_signature IN
      SELECT unnest(ARRAY[
        'open_tenancy_backfill_receipt(uuid, text, text)',
        'record_tenancy_backfill_unresolved(uuid, uuid, text)',
        'complete_tenancy_backfill_receipt(uuid, bigint, bigint, text)'
      ])
    LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature))
        IS NOT NULL
      THEN
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)},
          routine_signature,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    -- Migration 0291's classification assertion seam has the same shape: its
    -- own conditional GRANT block is skipped whenever opengeni_app does not yet
    -- exist, and it lives in the data schema rather than opengeni_private, so
    -- the blanket sweep above never reaches it. (Its inner capability predicate
    -- IS in opengeni_private and is covered by that sweep.)
    IF to_regprocedure(
      format(
        '%I.verify_organization_resource_classification(uuid,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.verify_organization_resource_classification(uuid, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Migration 0297's session ownership seams have the same shape: their own
    -- conditional GRANT block is skipped whenever opengeni_app does not yet
    -- exist, and they live in the data schema rather than opengeni_private, so
    -- the blanket sweep above never reaches them. (Their inner capability
    -- predicate IS in opengeni_private and is covered by that sweep.)
    IF to_regprocedure(
      format(
        '%I.classify_organization_session_ownership(uuid,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.classify_organization_session_ownership(uuid, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.backfill_organization_session_ownership(uuid,integer,boolean,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.backfill_organization_session_ownership(uuid, integer, boolean, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Migration 0340's bounded connection convergence and repaired parity
    -- seams also live in the data schema. Converge their exact grants for the
    -- supported migrate-then-provision order.
    FOREACH routine_signature IN ARRAY ARRAY[
      'classify_organization_connection_authority(uuid,text)',
      'backfill_organization_connection_authority(uuid,integer,boolean)',
      'inspect_organization_connection_authority_convergence(uuid,integer,uuid)',
      'check_organization_tenancy_parity(uuid,integer,integer)'
    ] LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature))
        IS NOT NULL
      THEN
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)},
          routine_signature,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    IF to_regclass(
      format(
        '%I.connection_authority_convergence_audit_capabilities',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE %I.connection_authority_convergence_audit_capabilities FROM %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Migration 0110 creates this target-schema-local SECURITY DEFINER
    -- capability before opengeni_app may exist. Re-converge its exact EXECUTE
    -- grant here so the supported migrate-then-provision order is equivalent to
    -- provisioning the role before that migration.
    IF to_regprocedure(
      format('%I.lock_nested_agent_depth_configuration()', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.lock_nested_agent_depth_configuration() TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.preference_registry_apply_lifecycle(text,uuid,integer,uuid,uuid,text,uuid,text,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.preference_registry_apply_lifecycle(text, uuid, integer, uuid, uuid, text, uuid, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.skill_apply_lifecycle(uuid,uuid,jsonb,jsonb)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.skill_apply_lifecycle(uuid,uuid,jsonb,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.skill_files_valid(jsonb) TO %I', ${literal(schema)}, ${literal(role)});
    END IF;
    IF to_regprocedure(format('%I.knowledge_entry_apply(uuid,uuid,jsonb,jsonb)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_index_claim(text,integer,integer) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_index_work(uuid,uuid,uuid,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
      IF to_regprocedure(format('%I.knowledge_index_billing_policy(uuid,uuid,uuid,text,timestamptz,bigint)', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_index_billing_policy(uuid,uuid,uuid,text,timestamptz,bigint) TO %I', ${literal(schema)}, ${literal(role)});
      END IF;
      IF to_regprocedure(format('%I.knowledge_index_wait_for_funding(uuid,uuid,uuid)', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_index_wait_for_funding(uuid,uuid,uuid) TO %I', ${literal(schema)}, ${literal(role)});
      END IF;
      IF to_regprocedure(format('%I.knowledge_index_paid_publication_guard(uuid,uuid,uuid)', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_index_paid_publication_guard(uuid,uuid,uuid) TO %I', ${literal(schema)}, ${literal(role)});
      END IF;
      IF to_regprocedure(format('%I.knowledge_visible_index_status(uuid,uuid,jsonb,jsonb,text)', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_visible_index_status(uuid,uuid,jsonb,jsonb,text) TO %I', ${literal(schema)}, ${literal(role)});
      END IF;
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.agent_instruction_apply(uuid,uuid,jsonb,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_entry_apply(uuid,uuid,jsonb,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_entry_confirm_legacy(uuid,uuid,jsonb,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_entry_read(uuid,uuid,jsonb,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_entry_prepare_file(uuid,uuid,jsonb,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.knowledge_document_prepare(uuid,uuid,uuid,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.agent_learning_manage(uuid,uuid,jsonb,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
    END IF;
    IF to_regprocedure(
      format('%I.preference_registry_lock_heads(uuid[])', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.preference_registry_lock_heads(uuid[]) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;


    IF to_regprocedure(
      format(
        '%I.preference_registry_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.preference_registry_get_or_create_snapshot(uuid, uuid, uuid, uuid, uuid, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Migration 0289 creates this definer accessor before opengeni_app may
    -- exist, so its migration-time GRANT is skipped on the supported
    -- migrate-then-provision order. Re-converge it here.
    IF to_regprocedure(
      format(
        '%I.preference_registry_activation_authority(uuid,uuid[])',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.preference_registry_activation_authority(uuid, uuid[]) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.preference_registry_create_knowledge_proposal_for_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid,text,uuid,text,text,text,text,integer,text,jsonb,timestamptz,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.preference_registry_create_knowledge_proposal_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, uuid, text, text, text, text, integer, text, jsonb, timestamptz, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.create_task_note_for_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid,text,text,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.create_task_note_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.archive_task_note_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, integer, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.list_task_notes_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, boolean, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.company_brain_context_get_or_create_selection(uuid,uuid,uuid,uuid,uuid,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.company_brain_context_get_or_create_selection(uuid, uuid, uuid, uuid, uuid, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.company_brain_inspect_context_receipts(uuid,uuid,text,uuid,timestamptz,uuid,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.company_brain_inspect_context_receipts(uuid, uuid, text, uuid, timestamptz, uuid, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Older-schema fixtures and the maintenance conversion can still prepare
    -- historical evidence; current runtimes receive only the undo/read seam.
    IF to_regclass(format('%I.knowledge_entries', ${literal(schema)})) IS NULL THEN
    IF to_regprocedure(
      format(
        '%I.evaluate_governed_learning_proposal(uuid,uuid,uuid,uuid,uuid,integer,uuid,uuid,uuid,uuid,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.evaluate_governed_learning_proposal(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.activate_governed_learning_decision(uuid,uuid,uuid,uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.activate_governed_learning_decision(uuid, uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.activate_human_confirmed_learning_decision(uuid,uuid,uuid,uuid,uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.activate_human_confirmed_learning_decision(uuid, uuid, uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;


    END IF;

    IF to_regprocedure(
      format('%I.undo_governed_learning_activation(uuid,uuid,uuid,uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.undo_governed_learning_activation(uuid, uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.inspect_governed_learning_decisions(uuid,uuid,text,integer)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.inspect_governed_learning_decisions(uuid, uuid, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.inspect_governed_learning_activations(uuid,uuid,text,integer)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.inspect_governed_learning_activations(uuid, uuid, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.inspect_governed_learning_activation_undos(uuid,uuid,text,integer)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.inspect_governed_learning_activation_undos(uuid, uuid, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.replace_task_note_for_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid,uuid,uuid,uuid,integer,text,text,integer,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.replace_task_note_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid, uuid, integer, text, text, integer, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.resolve_task_note_knowledge_promotion_source(uuid,uuid,uuid,uuid,uuid,integer,uuid,integer,text,text,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.resolve_task_note_knowledge_promotion_source(uuid, uuid, uuid, uuid, uuid, integer, uuid, integer, text, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Migration 0365 creates the advisory work-claim mutation capabilities
    -- before a custom runtime role may exist. Re-converge their exact grants
    -- for migrate-then-provision installs without exposing claim history or
    -- the write-capability ledger to direct runtime DML.
    FOREACH routine_signature IN ARRAY ${workClaimCapabilityRoutines} LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC',
          ${literal(schema)}, routine_signature
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)}, routine_signature, ${literal(role)}
        );
      END IF;
    END LOOP;
    IF to_regprocedure(
      format(
        '%I.workspace_instruction_policy_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.workspace_instruction_policy_get_or_create_snapshot(uuid, uuid, uuid, uuid, uuid, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.company_profile_apply_activation(uuid,text,uuid,uuid,uuid,uuid,bigint,text,text,text,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.company_profile_apply_activation(uuid, text, uuid, uuid, uuid, uuid, bigint, text, text, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.company_profile_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.company_profile_get_or_create_snapshot(uuid, uuid, uuid, uuid, uuid, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.propose_company_profile_for_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid,text,text,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.propose_company_profile_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.propose_company_profile_for_attempt_v2(uuid,uuid,uuid,uuid,uuid,integer,uuid,uuid,text,text,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.propose_company_profile_for_attempt_v2(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, text, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.confirm_company_profile_for_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid,uuid,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.confirm_company_profile_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.get_company_profile_agent_policy(uuid,uuid,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.get_company_profile_agent_policy(uuid, uuid, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.update_company_profile_agent_policy(uuid,uuid,text,text,bigint,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.update_company_profile_agent_policy(uuid, uuid, text, text, bigint, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;

    IF to_regprocedure(
      format('%I.workspace_learning_policy_source_overrides_valid(jsonb)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.workspace_learning_policy_source_overrides_valid(jsonb) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.workspace_learning_policy_hash(text,jsonb)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.workspace_learning_policy_hash(text, jsonb) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.workspace_learning_policy_get_or_create_snapshot(uuid,uuid,uuid,uuid,uuid,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.workspace_learning_policy_get_or_create_snapshot(uuid, uuid, uuid, uuid, uuid, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.slack_task_policy_update(uuid,text,uuid,uuid,jsonb,uuid,bigint,text,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.slack_task_policy_update(uuid, text, uuid, uuid, jsonb, uuid, bigint, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.scoped_knowledge_apply_lifecycle(uuid,text,uuid,text,bigint,text,text,text,text,text,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.scoped_knowledge_apply_lifecycle(uuid, text, uuid, text, bigint, text, text, text, text, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Migration 0197 creates this target-schema-local SECURITY DEFINER lock
    -- before opengeni_app may exist. Re-converge only its exact EXECUTE grant
    -- for the supported migrate-then-provision install order; keep PUBLIC
    -- revoked and do not widen table privileges.
    IF to_regprocedure(
      format(
        '%I.knowledge_source_sync_lock_authority(uuid,uuid,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.knowledge_source_sync_lock_authority(uuid, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.knowledge_source_sync_lock_authority(uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    -- Migration 0243 adds the exact Google Drive object authorization and
    -- safe-citation projections. Re-converge both capabilities for the same
    -- supported migrate-then-provision order without granting direct mutation
    -- of their append-only ACL evidence tables.
    IF to_regprocedure(
      format(
        '%I.google_drive_file_authorized(uuid,uuid,text,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.google_drive_file_authorized(uuid, uuid, text, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.google_drive_file_authorized(uuid, uuid, text, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.google_drive_document_citation(uuid,uuid,text,uuid,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.google_drive_document_citation(uuid, uuid, text, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.google_drive_document_citation(uuid, uuid, text, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.ensure_managed_human_personal_workspace(uuid,text,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.ensure_managed_human_personal_workspace(uuid, text, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.ensure_managed_human_personal_workspace(uuid, text, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    FOREACH routine_signature IN ARRAY ${organizationMembershipLifecycleRoutines} LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC',
          ${literal(schema)}, routine_signature
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)}, routine_signature, ${literal(role)}
        );
      END IF;
    END LOOP;
    IF to_regprocedure(format('%I.ensure_canonical_human_identity(text,text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.ensure_canonical_human_identity(text, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.ensure_canonical_human_identity(text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.validate_canonical_human_session(text,text,boolean)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.validate_canonical_human_session(text, text, boolean) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.validate_canonical_human_session(text, text, boolean) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.get_canonical_human_identity_projection(text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.get_canonical_human_identity_projection(text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.get_canonical_human_identity_projection(text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.apply_canonical_human_identity_operation(uuid,text,bigint,text,uuid,text,text,text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.apply_canonical_human_identity_operation(uuid, text, bigint, text, uuid, text, text, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.apply_canonical_human_identity_operation(uuid, text, bigint, text, uuid, text, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.mutate_managed_sign_in_method(text,text,jsonb)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.mutate_managed_sign_in_method(text,text,jsonb) TO %I', ${literal(schema)}, ${literal(role)});
    END IF;
    FOREACH routine_signature IN ARRAY ${managedAuthSessionSetRoutines} LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC',
          ${literal(schema)}, routine_signature
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)}, routine_signature, ${literal(role)}
        );
      END IF;
    END LOOP;
    FOREACH routine_signature IN ARRAY ${organizationRecoveryRoutines} LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC',
          ${literal(schema)}, routine_signature
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.%s TO %I',
          ${literal(schema)}, routine_signature, ${literal(role)}
        );
      END IF;
    END LOOP;
    -- Migration 0225 creates these target-schema-local session visibility
    -- capabilities before opengeni_app may exist. Re-converge their exact
    -- EXECUTE grants for migrate-then-provision installs without granting
    -- blanket execution on target-schema routines.
    IF to_regprocedure(
      format(
        '%I.session_private_actor_visible(uuid,uuid,uuid,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_private_actor_visible(uuid, uuid, uuid, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_private_actor_visible(uuid, uuid, uuid, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.session_reference_visible(uuid,uuid,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_reference_visible(uuid, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_reference_visible(uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.session_private_actor_visible_keys()',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_private_actor_visible_keys() FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_private_actor_visible_keys() TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.transition_session_visibility(uuid,uuid,uuid,text,text,integer,text,text,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.transition_session_visibility(uuid, uuid, uuid, text, text, integer, text, text, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.transition_session_visibility(uuid, uuid, uuid, text, text, integer, text, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.session_visibility_change_blocker(uuid,uuid,uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_visibility_change_blocker(uuid, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_visibility_change_blocker(uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.session_visibility_foreign_authority_items(uuid,uuid,uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_visibility_foreign_authority_items(uuid, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_visibility_foreign_authority_items(uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.fork_session_content(uuid,uuid,uuid,text,uuid,text,text,text,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, text, text, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, text, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.fork_session_content(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.fork_session_content(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.replay_applied_session_fork(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.replay_applied_session_fork(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.replay_applied_session_fork(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.fork_session_content_with_runtime(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,jsonb,uuid,uuid,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.fork_session_content_with_runtime(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, jsonb, uuid, uuid, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.fork_session_content_with_runtime(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, jsonb, uuid, uuid, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.replay_applied_session_fork_with_runtime(uuid,uuid,uuid,text,uuid,text,boolean,text,text,integer,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.replay_applied_session_fork_with_runtime(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.replay_applied_session_fork_with_runtime(uuid, uuid, uuid, text, uuid, text, boolean, text, text, integer, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.session_tenancy_product_activated(uuid,integer)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_tenancy_product_activated(uuid, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_tenancy_product_activated(uuid, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.session_tenancy_any_product_activation() FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.session_tenancy_any_product_activation() TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.assert_session_tenancy_quiescent(uuid, uuid, uuid, boolean) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.assert_session_tenancy_quiescent(uuid, uuid, uuid, boolean) FROM %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.get_private_session_create_policy(uuid,uuid,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.get_private_session_create_policy(uuid, uuid, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.get_private_session_create_policy(uuid, uuid, text) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.get_organization_private_session_settings(uuid,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.get_organization_private_session_settings(uuid, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.get_organization_private_session_settings(uuid, text) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.update_organization_private_session_settings(uuid,text,boolean,bigint,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.update_organization_private_session_settings(uuid, text, boolean, bigint, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.update_organization_private_session_settings(uuid, text, boolean, bigint, uuid) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.organization_private_sessions_enabled(uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.organization_private_sessions_enabled(uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.organization_private_sessions_enabled(uuid) FROM %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    -- The trial-credit kill switch setter is operator-only (migration owner).
    -- Reprovisioning repairs any accidental runtime or PUBLIC grant.
    IF to_regprocedure(format('%I.set_subscription_plan_catalog(jsonb,text,text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.set_subscription_plan_catalog(jsonb,text,text) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.set_subscription_plan_catalog(jsonb,text,text) FROM %I', ${literal(schema)}, ${literal(role)});
    END IF;
    FOREACH routine_signature IN ARRAY ARRAY[${[...SUBSCRIPTION_PLAN_RUNTIME_ROUTINES, ...BILLING_SUBSCRIPTION_OPERATION_ROUTINES].map(literal).join(", ")}] LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC', ${literal(schema)}, routine_signature);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.%s TO %I', ${literal(schema)}, routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    FOREACH routine_signature IN ARRAY ARRAY['subscription_plan_definition(text)', 'plan_period_usage(' || quote_ident(${literal(schema)}) || '.plan_credit_periods,timestamptz)', 'plan_general_balance(uuid)', 'expire_refunded_plan_credit()', 'enforce_organization_plan_seats()'] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM PUBLIC', routine_signature);
        EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM %I', routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    IF to_regprocedure(format('%I.set_credit_promotion_policy(jsonb,text,text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.set_credit_promotion_policy(jsonb,text,text) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.set_credit_promotion_policy(jsonb,text,text) FROM %I', ${literal(schema)}, ${literal(role)});
    END IF;
    IF to_regprocedure(
      format('%I.set_verified_signup_trial_credits_enabled(boolean,text,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.set_verified_signup_trial_credits_enabled(boolean, text, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.set_verified_signup_trial_credits_enabled(boolean, text, text) FROM %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    -- The new-account sign-up switch setter is operator-only (migration owner).
    IF to_regprocedure(
      format('%I.set_managed_auth_new_signups_enabled(boolean,text,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.set_managed_auth_new_signups_enabled(boolean, text, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.set_managed_auth_new_signups_enabled(boolean, text, text) FROM %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.open_private_session_create_capability(uuid,uuid,uuid,text)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.open_private_session_create_capability(uuid, uuid, uuid, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.open_private_session_create_capability(uuid, uuid, uuid, text) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.close_private_session_create_capability(uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.close_private_session_create_capability(uuid) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.open_private_child_session_create_capability(uuid,uuid,uuid,uuid,uuid,uuid,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.open_private_child_session_create_capability(uuid,uuid,uuid,uuid,uuid,uuid,integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.open_private_child_session_create_capability(uuid,uuid,uuid,uuid,uuid,uuid,integer) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    -- 0851's migration grants the atomic agent-child creation seam only to
    -- roles that existed then; a role provisioned later needs it here too.
    IF to_regprocedure(
      format(
        '%I.create_agent_child_session(uuid,uuid,uuid,uuid,uuid,integer,jsonb)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.create_agent_child_session(uuid,uuid,uuid,uuid,uuid,integer,jsonb) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.create_agent_child_session(uuid,uuid,uuid,uuid,uuid,integer,jsonb) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    FOREACH routine_signature IN ARRAY ARRAY[${SUBSCRIPTION_SNAPSHOT_VALIDATOR_ROUTINES.map(literal).join(", ")}] LOOP
      IF to_regprocedure(format('%I.%s', ${literal(schema)}, routine_signature)) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC', ${literal(schema)}, routine_signature);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.%s TO %I', ${literal(schema)}, routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    IF to_regprocedure(
      format(
        '%I.resolve_session_attempt_personal_resources(uuid,uuid,uuid)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.resolve_session_attempt_personal_resources(uuid, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.resolve_session_attempt_personal_resources(uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.accept_turn_personal_resource_attachment(uuid,uuid,uuid,uuid,text,integer,boolean,integer)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.accept_turn_personal_resource_attachment(uuid, uuid, uuid, uuid, text, integer, boolean, integer) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.accept_turn_personal_resource_attachment(uuid, uuid, uuid, uuid, text, integer, boolean, integer) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.list_owned_connection_accounts(uuid,uuid)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.list_owned_connection_accounts(uuid,uuid) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.list_owned_connection_accounts(uuid,uuid) TO %I', ${literal(schema)}, ${literal(role)});
    END IF;
    IF to_regprocedure(format('%I.list_self_user_resource_authorities(uuid,uuid,text,uuid,integer)', ${literal(schema)}))
      IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.list_self_user_resource_authorities(uuid) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.list_self_user_resource_authorities(uuid) FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.issue_self_user_resource_grant(uuid, uuid, uuid, text, text, text, uuid, boolean) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.issue_self_user_resource_grant(uuid, uuid, uuid, text, text, text, uuid, boolean) FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.revoke_self_user_resource_grant(uuid, uuid) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.revoke_self_user_resource_grant(uuid, uuid) FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.list_self_user_resource_authorities(uuid, uuid, text, uuid, integer) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.list_self_user_resource_authorities(uuid, uuid, text, uuid, integer) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.issue_self_user_resource_grant(uuid, uuid, uuid, text, text, text, uuid, integer, boolean) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.issue_self_user_resource_grant(uuid, uuid, uuid, text, text, text, uuid, integer, boolean) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.revoke_self_user_resource_grant(uuid, uuid, uuid) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.revoke_self_user_resource_grant(uuid, uuid, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.authorize_session_attempt_personal_resource_reads(uuid, uuid, uuid) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.authorize_session_attempt_personal_resource_reads(uuid, uuid, uuid) TO %I', ${literal(schema)}, ${literal(role)});
    END IF;
    IF to_regprocedure(format('%I.resolve_accepted_connection_use(uuid,uuid,uuid,uuid,uuid,integer,uuid,text,text,uuid,text,text,text,text)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.resolve_accepted_connection_use(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, text, uuid, text, text, text, text) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.resolve_accepted_connection_use(uuid, uuid, uuid, uuid, uuid, integer, uuid, text, text, uuid, text, text, text, text) TO %I', ${literal(schema)}, ${literal(role)});
    END IF;
    IF to_regprocedure(
      format('%I.get_self_personal_github_repository_selection(uuid,uuid,text,uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.get_self_personal_github_repository_selection(uuid,uuid,text,uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.get_self_personal_github_repository_selection(uuid,uuid,text,uuid) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.mutate_self_personal_github_repository_selection(uuid,uuid,text,uuid,bigint,bigint,text,jsonb,boolean) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.mutate_self_personal_github_repository_selection(uuid,uuid,text,uuid,bigint,bigint,text,jsonb,boolean) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE %I.personal_github_repository_selection_heads, %I.personal_github_repository_selections, %I.personal_github_repository_selection_operations FROM %I',
        ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format('%I.create_personal_document_authority(uuid,uuid,uuid)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.create_personal_document_authority(uuid, uuid, uuid) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.create_personal_document_authority(uuid, uuid, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.resolve_document_original_file(uuid, uuid, text, uuid) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.resolve_document_original_file(uuid, uuid, text, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.prepare_session_attempt_personal_document_reads(uuid, uuid, uuid, uuid) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.prepare_session_attempt_personal_document_reads(uuid, uuid, uuid, uuid) FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.resolve_session_attempt_personal_document_reads(uuid, uuid, uuid, uuid) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.resolve_session_attempt_personal_document_reads(uuid, uuid, uuid, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.personal_document_authority_capability_active(text) FROM PUBLIC');
      EXECUTE format('GRANT EXECUTE ON FUNCTION opengeni_private.personal_document_authority_capability_active(text) TO %I', ${literal(role)});
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE opengeni_private.personal_document_authority_capabilities FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.session_attempt_personal_document_admissions FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.session_attempt_personal_document_snapshots FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.personal_document_once_consumption_receipts FROM %I', ${literal(schema)}, ${literal(role)});
    END IF;
    IF to_regprocedure(
      format('%I.reclassify_document_authority(jsonb)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON FUNCTION %I.reclassify_document_authority(jsonb) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.reclassify_document_authority(jsonb) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.list_document_authority_reclassifications(uuid, uuid, text, uuid, integer, timestamptz, uuid) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.list_document_authority_reclassifications(uuid, uuid, text, uuid, integer, timestamptz, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.run_document_default_collection_backfill(jsonb) FROM PUBLIC', ${literal(schema)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.run_document_default_collection_backfill(jsonb) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.document_migration_capability_active(text) FROM PUBLIC');
      EXECUTE format('GRANT EXECUTE ON FUNCTION opengeni_private.document_migration_capability_active(text) TO %I', ${literal(role)});
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE opengeni_private.document_migration_capabilities FROM %I', ${literal(role)});
      EXECUTE format('GRANT SELECT ON TABLE %I.document_authority_reclassifications TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE INSERT, UPDATE, DELETE ON TABLE %I.document_authority_reclassifications FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.document_default_collection_backfill_runs, %I.document_default_collection_backfill_operations, %I.document_default_collection_backfill_receipts FROM %I', ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(role)});
      IF to_regprocedure(
        format('%I.list_document_default_collection_backfill_runs(jsonb)', ${literal(schema)})
      ) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %I.list_document_default_collection_backfill_runs(jsonb) FROM PUBLIC', ${literal(schema)});
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.list_document_default_collection_backfill_runs(jsonb) TO %I', ${literal(schema)}, ${literal(role)});
        EXECUTE format('REVOKE ALL ON FUNCTION %I.get_document_default_collection_backfill_audit(jsonb) FROM PUBLIC', ${literal(schema)});
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.get_document_default_collection_backfill_audit(jsonb) TO %I', ${literal(schema)}, ${literal(role)});
        EXECUTE format('REVOKE ALL ON FUNCTION %I.list_organization_document_authority_reclassifications(jsonb) FROM PUBLIC', ${literal(schema)});
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.list_organization_document_authority_reclassifications(jsonb) TO %I', ${literal(schema)}, ${literal(role)});
        EXECUTE format('REVOKE ALL ON FUNCTION %I.document_migration_audit_capability_active(text) FROM PUBLIC', ${literal(schema)});
        EXECUTE format('REVOKE ALL ON FUNCTION %I.document_migration_audit_capability_active(text) FROM %I', ${literal(schema)}, ${literal(role)});
        EXECUTE format('REVOKE ALL ON FUNCTION %I.assert_document_migration_audit_authority(jsonb) FROM PUBLIC', ${literal(schema)});
        EXECUTE format('REVOKE ALL ON FUNCTION %I.assert_document_migration_audit_authority(jsonb) FROM %I', ${literal(schema)}, ${literal(role)});
        EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.document_migration_audit_capabilities FROM %I', ${literal(schema)}, ${literal(role)});
      END IF;
    END IF;
    IF to_regprocedure(
      format('%I.create_scoped_variable_set(uuid,uuid,text,text,text,jsonb,boolean)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.create_scoped_variable_set(uuid, uuid, text, text, text, jsonb, boolean) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.list_scoped_variable_sets(uuid, uuid, uuid, text, text) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.count_scoped_variable_sets(uuid, uuid, text) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.mutate_scoped_variable_set(uuid, uuid, uuid, text, text, boolean, text, boolean, text, text, boolean) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.read_scoped_variable_set_secret(uuid, uuid, uuid, text, text, text, uuid, uuid, uuid, integer) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.materialize_scoped_variable_set_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.materialize_scoped_variable_set_for_session(uuid, uuid, uuid, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.workspace_variable_sets FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.workspace_variable_set_variables FROM %I', ${literal(schema)}, ${literal(role)});
    END IF;
    IF to_regprocedure(
      format('%I.list_vaults_for_subject(uuid,jsonb)', ${literal(schema)})
    ) IS NOT NULL THEN
      -- Vaults (0739): the routines are the only way in; no table privileges.
      DECLARE
        vault_routine text;
        vault_table text;
      BEGIN
        FOREACH vault_routine IN ARRAY ARRAY[${VAULT_RUNTIME_ROUTINES.map((routine) => literal(routine)).join(", ")}] LOOP
          -- Later vault routines arrive with later migrations; runtime posture
          -- reports any that are missing.
          IF to_regprocedure(format('%I.%s', ${literal(schema)}, vault_routine)) IS NOT NULL THEN
            EXECUTE format('REVOKE ALL ON FUNCTION %I.%s FROM PUBLIC', ${literal(schema)}, vault_routine);
            EXECUTE format('GRANT EXECUTE ON FUNCTION %I.%s TO %I', ${literal(schema)}, vault_routine, ${literal(role)});
          END IF;
        END LOOP;
        FOREACH vault_table IN ARRAY ARRAY[${VAULT_TABLES.map((table) => literal(table)).join(", ")}] LOOP
          EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.%I FROM %I', ${literal(schema)}, vault_table, ${literal(role)});
        END LOOP;
        EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE opengeni_private.vault_authority_capabilities FROM %I', ${literal(role)});
      END;
    END IF;
    IF to_regprocedure(
      format('%I.create_scoped_rig(uuid,uuid,text,text,text,text,jsonb,boolean)', ${literal(schema)})
    ) IS NOT NULL THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.create_scoped_rig(uuid, uuid, text, text, text, text, jsonb, boolean) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.list_scoped_rigs(uuid, uuid, uuid, text, text) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.count_scoped_rigs(uuid, uuid, text) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.mutate_scoped_rig(uuid, uuid, uuid, text, text, boolean, text, boolean, boolean) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.finalize_scoped_enrollment(uuid, uuid, text, text, boolean, boolean, text, text, text, boolean) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.list_scoped_enrollments(uuid, uuid, uuid, text) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.get_scoped_sandbox(uuid, uuid, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      IF to_regprocedure(format('%I.get_session_machine_access(uuid,uuid,uuid)', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.get_session_machine_access(uuid,uuid,uuid) TO %I', ${literal(schema)}, ${literal(role)});
      END IF;
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.authorize_scoped_sandbox_attach(uuid, uuid, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.materialize_scoped_rig_version_for_attempt(uuid, uuid, uuid, uuid, uuid, integer) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.authorize_session_attempt_personal_machine(uuid, uuid, uuid, uuid, uuid, integer, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.assert_session_attempt_personal_machine(uuid, uuid, uuid, uuid, uuid, integer, uuid, boolean) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.list_scoped_machine_dependent_sessions(uuid, uuid, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('GRANT EXECUTE ON FUNCTION %I.detach_scoped_machine_dependent_sessions(uuid, uuid, uuid) TO %I', ${literal(schema)}, ${literal(role)});
      IF to_regprocedure(
        format('%I.change_connected_machine_audience(uuid,uuid,uuid,bigint,text,text,boolean)', ${literal(schema)})
      ) IS NOT NULL THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.preview_connected_machine_audience_change(uuid, uuid, uuid, text, text, boolean) TO %I', ${literal(schema)}, ${literal(role)});
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.change_connected_machine_audience(uuid, uuid, uuid, bigint, text, text, boolean) TO %I', ${literal(schema)}, ${literal(role)});
      END IF;
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.session_attempt_connected_machine_authorizations FROM %I', ${literal(schema)}, ${literal(role)});
      IF to_regprocedure(format('%I.consent_session_turn_personal_machine(uuid,uuid,uuid,uuid)', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.consent_session_turn_personal_machine(uuid,uuid,uuid,uuid) TO %I', ${literal(schema)}, ${literal(role)});
        EXECUTE format('GRANT EXECUTE ON FUNCTION %I.get_session_attempt_machine(uuid,uuid,uuid,uuid,uuid,integer,uuid,uuid,boolean,boolean) TO %I', ${literal(schema)}, ${literal(role)});
        EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I.session_turn_machine_consents, %I.session_attempt_machine_consents FROM %I', ${literal(schema)}, ${literal(schema)}, ${literal(role)});
        EXECUTE format('REVOKE ALL ON FUNCTION %I.live_session_turn_machine_consent(uuid), %I.bind_session_attempt_machine_consent(uuid,uuid,uuid), %I.assert_session_attempt_machine_consent(uuid,uuid,uuid,uuid,uuid,integer,uuid,boolean,boolean) FROM %I', ${literal(schema)}, ${literal(schema)}, ${literal(schema)}, ${literal(role)});
      END IF;
    END IF;
    IF to_regprocedure(
      format(
        '%I.freeze_scheduled_task_personal_resources(uuid,uuid,uuid,bigint)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.freeze_scheduled_task_personal_resources(uuid, uuid, uuid, bigint) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.freeze_scheduled_task_personal_resources(uuid, uuid, uuid, bigint) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.clone_scheduled_task_personal_resource_authority(uuid, uuid, uuid, bigint, bigint) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.clone_scheduled_task_personal_resource_authority(uuid, uuid, uuid, bigint, bigint) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
      IF to_regprocedure(format('%I.create_scheduled_agent_run_with_admission(uuid,uuid,uuid,uuid,bigint,text,text,text,timestamp with time zone,timestamp with time zone,jsonb)', ${literal(schema)})) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.create_scheduled_agent_run_with_admission(uuid, uuid, uuid, uuid, bigint, text, text, text, timestamp with time zone, timestamp with time zone, jsonb) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.create_scheduled_agent_run_with_admission(uuid, uuid, uuid, uuid, bigint, text, text, text, timestamp with time zone, timestamp with time zone, jsonb) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.scheduled_task_run_connection_authority_subject(uuid, uuid, uuid) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.scheduled_task_run_connection_authority_subject(uuid, uuid, uuid) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.scheduled_task_personal_resource_authority_subject(uuid, uuid, uuid, bigint) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.scheduled_task_personal_resource_authority_subject(uuid, uuid, uuid, bigint) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.record_scheduled_task_revision_authority(uuid, uuid, uuid, bigint) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.record_scheduled_task_revision_authority(uuid, uuid, uuid, bigint) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.clone_scheduled_task_revision_authority(uuid, uuid, uuid, bigint, bigint) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.clone_scheduled_task_revision_authority(uuid, uuid, uuid, bigint, bigint) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.scheduled_task_revision_authority_subject(uuid, uuid, uuid, bigint) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.scheduled_task_revision_authority_subject(uuid, uuid, uuid, bigint) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.scheduled_task_revision_authority_snapshot(uuid, uuid, uuid, bigint) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.scheduled_task_revision_authority_snapshot(uuid, uuid, uuid, bigint) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.validate_scheduled_agent_run_live_authority(uuid, uuid, uuid) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.validate_scheduled_agent_run_live_authority(uuid, uuid, uuid) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.scheduled_scoped_rig_version_metadata(uuid, uuid, text, uuid, uuid) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.scheduled_scoped_rig_version_metadata(uuid, uuid, text, uuid, uuid) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        IF to_regprocedure(format(
          '%I.scheduled_variable_set_expected_generation_for_attempt(uuid,uuid,uuid,uuid,uuid,integer,uuid)',
          ${literal(schema)}
        )) IS NOT NULL THEN
          EXECUTE format(
            'REVOKE ALL ON FUNCTION %I.scheduled_variable_set_expected_generation_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid) FROM PUBLIC',
            ${literal(schema)}
          );
          EXECUTE format(
            'GRANT EXECUTE ON FUNCTION %I.scheduled_variable_set_expected_generation_for_attempt(uuid, uuid, uuid, uuid, uuid, integer, uuid) TO %I',
            ${literal(schema)}, ${literal(role)}
          );
        END IF;
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.bind_scheduled_task_run_session(uuid, uuid, uuid, uuid) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.bind_scheduled_task_run_session(uuid, uuid, uuid, uuid) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL ON FUNCTION %I.transition_scheduled_agent_run(uuid, uuid, uuid, uuid, uuid, text, text) FROM PUBLIC',
          ${literal(schema)}
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION %I.transition_scheduled_agent_run(uuid, uuid, uuid, uuid, uuid, text, text) TO %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE DELETE ON TABLE %I.scheduled_tasks, %I.scheduled_task_runs FROM %I',
          ${literal(schema)}, ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL PRIVILEGES ON TABLE %I.scheduled_task_connection_authority_snapshots FROM %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL PRIVILEGES ON TABLE %I.scheduled_task_run_connection_authority_snapshots FROM %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL PRIVILEGES ON TABLE %I.scheduled_task_reusable_connection_materializations FROM %I',
          ${literal(schema)}, ${literal(role)}
        );
        EXECUTE format(
          'REVOKE ALL PRIVILEGES ON TABLE %I.scheduled_task_revision_authorities FROM %I',
          ${literal(schema)}, ${literal(role)}
        );
      END IF;
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.materialize_scheduled_task_reusable_session_from_run(uuid, uuid, uuid, uuid, uuid, bigint, text) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.materialize_scheduled_task_reusable_session_from_run(uuid, uuid, uuid, uuid, uuid, bigint, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL ON FUNCTION %I.scheduled_task_run_personal_resource_authority(uuid, uuid, uuid) FROM PUBLIC',
        ${literal(schema)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.scheduled_task_run_personal_resource_authority(uuid, uuid, uuid) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.scoped_knowledge_advance_source_acl(uuid,uuid,bigint,bigint,uuid,text,text,text,text,text,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.scoped_knowledge_advance_source_acl(uuid, uuid, bigint, bigint, uuid, text, text, text, text, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.scoped_knowledge_complete_sync(uuid,uuid,text,text,timestamptz,jsonb,text,text,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.scoped_knowledge_complete_sync(uuid, uuid, text, text, timestamptz, jsonb, text, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(
      format(
        '%I.scoped_knowledge_advance_object_version(uuid,uuid,bigint,bigint,uuid,text,text,text,text,text,text)',
        ${literal(schema)}
      )
    ) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.scoped_knowledge_advance_object_version(uuid, uuid, bigint, bigint, uuid, text, text, text, text, text, text) TO %I',
        ${literal(schema)},
        ${literal(role)}
      );
    END IF;
    EXECUTE format('GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA %I TO %I', ${literal(schema)}, ${literal(role)});
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I REVOKE ALL PRIVILEGES ON TABLES FROM %I',
      owner_role,
      ${literal(schema)},
      ${literal(role)}
    );
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA %I GRANT USAGE, SELECT ON SEQUENCES TO %I',
      owner_role,
      ${literal(schema)},
      ${literal(role)}
    );
  END IF;
  IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'opengeni_private') THEN
    EXECUTE format('GRANT USAGE ON SCHEMA opengeni_private TO %I', ${literal(role)});
    EXECUTE format('REVOKE CREATE ON SCHEMA opengeni_private FROM %I', ${literal(role)});
    EXECUTE format('GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA opengeni_private TO %I', ${literal(role)});
    FOREACH routine_signature IN ARRAY ARRAY[${MAINTENANCE_PROBE_OWNER_ROUTINES.map(literal).join(",")} ] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION opengeni_private.%s FROM PUBLIC, %I',
          routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    -- Deferred definers stay withheld until the previous release knows them
    -- (DEFERRED_RUNTIME_PRIVATE_ROUTINES; empty when none is withheld).
    FOREACH routine_signature IN ARRAY ARRAY[${DEFERRED_RUNTIME_PRIVATE_ROUTINES.map(literal).join(",")} ]::text[] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION opengeni_private.%s FROM PUBLIC, %I',
          routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    -- An upgraded provisioner can run before migrations. Do not start a
    -- worker on an earlier implementation of the Spend fold. Keep this in
    -- the same transaction as the schema-wide grant above.
    IF to_regprocedure('opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean)') IS NOT NULL THEN
      IF to_regclass(format('%I.schema_migrations', ${literal(schema)})) IS NOT NULL THEN
        SELECT EXISTS (SELECT 1 FROM ${identifier(schema)}.schema_migrations
          WHERE name = '2056_insights_usage_charge_rollups_runtime_grant.sql') INTO spend_fold_granted;
      END IF;
      IF NOT spend_fold_granted THEN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION opengeni_private.maintain_insights_usage_charge_rollups_v1(integer,boolean) FROM %I', ${literal(role)});
      END IF;
    END IF;
    FOREACH routine_signature IN ARRAY ${retiringOwnerOnlyRoutines} LOOP
      IF to_regprocedure(routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, %I',
          routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    FOREACH routine_signature IN ARRAY ARRAY[
      'subscription_connection_visible(uuid,uuid,uuid,text,text,uuid,text,text)',
      'authorize_subscription_ownerless_session_access(uuid,uuid,uuid,uuid)',
      'authorize_subscription_personal_placement_access(uuid,uuid,uuid,uuid,text,uuid,bigint,text,text)',
      'subscription_codex_refresh_write_allowed(uuid,uuid,uuid)',
      'resolve_subscription_codex_apps_designation(uuid,uuid)',
      'read_subscription_codex_apps_credential(uuid,uuid,uuid)',
      'begin_subscription_codex_apps_refresh(uuid,uuid,uuid)',
      'persist_subscription_codex_apps_refresh(uuid,uuid,uuid,bigint,text,timestamptz,timestamptz)',
      'fail_subscription_codex_apps_refresh(uuid,uuid,uuid,bigint,text)',
      'subscription_codex_reset_authority(uuid,uuid,uuid,text)',
      'subscription_codex_reset_credit_fence(uuid,uuid,uuid,text,text,uuid)',
      'subscription_codex_owner_capability_held(uuid,text[],text,uuid,boolean)',
      'subscription_codex_owner_membership_held(uuid,uuid)',
      'subscription_core_owner_capability_held(text,uuid,text[],text,uuid,boolean)',
      'subscription_core_owner_membership_held(uuid,uuid)',
      'subscription_core_refresh_write_allowed(text,uuid,uuid,uuid)',
      'begin_subscription_core_refresh(text,uuid,uuid,uuid,uuid,text,text,uuid,text,bigint)',
      'persist_subscription_core_refresh(text,uuid,uuid,uuid,uuid,uuid,bigint,text,timestamptz,timestamptz)',
      'persist_subscription_core_refresh_with_plan(text,uuid,uuid,uuid,uuid,uuid,bigint,text,timestamptz,timestamptz,text)',
      'fail_subscription_core_refresh(text,uuid,uuid,uuid,uuid,uuid,bigint,text)',
      'quarantine_subscription_core_connection(text,uuid,uuid,uuid,uuid,uuid,text,bigint,bigint,text,text,timestamptz)',
      'recover_subscription_core_connection_health(text,uuid,uuid,uuid,uuid)',
      'subscription_core_acceptance_authority_v2(text,uuid,uuid,uuid,text)',
      'subscription_core_task_authority_v2(text,uuid,uuid,uuid,text)',
      'subscription_core_revision_authority_v2(uuid,uuid,uuid,bigint)',
      'read_subscription_core_connection_credential(text,uuid,uuid,uuid,uuid,uuid,text,bigint)',
      'begin_subscription_core_connection_refresh(text,uuid,uuid,uuid,uuid,uuid,text,bigint)',
      'persist_subscription_core_connection_refresh(text,uuid,uuid,uuid,bigint,text,timestamptz,timestamptz)',
      'fail_subscription_core_connection_refresh(text,uuid,uuid,uuid,bigint,text)',
      'connect_subscription_core_personal(text,uuid,uuid,text,text,text,text,text,jsonb,timestamptz,timestamptz,text,text,text)',
      'connect_subscription_core_personal(text,uuid,uuid,text,text,text,text,text,jsonb,timestamptz,timestamptz,text,text,text,text)',
      'subscription_authority_carrier_inserted_now(text,uuid,uuid,bigint)',
      'disconnect_subscription_core_connection(text,uuid,uuid,text,uuid)',
      'manage_subscription_core_personal(text,uuid,uuid,text,uuid,text,text,boolean,integer)',
      'subscription_core_personal_connections(text,uuid,uuid,text)',
      'subscription_core_personal_connection_versions(text,uuid,uuid,text)',
      'subscription_core_personal_sharing(text,uuid,text,uuid,integer)',
      'read_subscription_core_owned_connection_credential(text,uuid,uuid,text,uuid)',
      'begin_subscription_core_owned_connection_refresh(text,uuid,uuid,text,uuid)',
      'record_subscription_core_owned_connection_quota(text,uuid,uuid,text,uuid,bigint,bigint,jsonb,timestamptz)',
      'subscription_core_reach(text,uuid,uuid)',
      'set_subscription_core_reach(text,uuid,uuid,boolean,boolean)',
      'set_subscription_core_reach_allocator(text,uuid,uuid,boolean)',
      'subscription_provider_cutover_committed(text)',
      'copy_subscription_authority_compat(text,text,uuid,uuid,bigint)',
      'read_subscription_authority_compat(text,text,uuid,uuid,bigint)',
      'subscription_authority_compat_providers()',
      'subscription_organization_admin(uuid)',
      'subscription_people_assignment_visible(uuid,uuid,uuid,text,text)',
      'subscription_person_preference_visible(uuid,uuid,text,text)',
      'subscription_apps_designation_allowed(uuid,uuid,uuid)',
      'subscription_apps_designation_manage_allowed(uuid,uuid,uuid)',
      'authorize_subscription_service_session_access(uuid,uuid,uuid,uuid,text)'
    ] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION opengeni_private.%s TO %I',
          routine_signature,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    -- The Codex Apps designation target helper returns a full connection row;
    -- only its owner-run callers may execute it, never the runtime role.
    IF to_regprocedure('opengeni_private.subscription_codex_apps_designation_target(uuid,uuid)') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.subscription_codex_apps_designation_target(uuid,uuid) FROM %I',
        ${literal(role)}
      );
    END IF;
    -- M3 PR 3b: the capability internals and the revision-authority trigger
    -- function are owner-only. Migration 0707: the neutral writers' caller
    -- check, capability internals and connection target are owner-only.
    -- Migration 0713: the provider-keyed auto-assignment apply path is
    -- owner-only.
    -- Triggers fire without the caller holding EXECUTE.
    FOREACH routine_signature IN ARRAY ARRAY[
      'grant_subscription_codex_owner_capability(text,uuid,uuid,text,uuid)',
      'drop_subscription_codex_owner_capabilities(uuid)',
      'derive_scheduled_revision_subscription_authority()',
      'subscription_core_writer_context(text,uuid,uuid,text)',
      'grant_subscription_core_owner_capability(text,text,uuid,uuid,text,uuid)',
      'drop_subscription_core_owner_capabilities(text,uuid)',
      'subscription_core_connection_target(text,uuid,uuid,uuid,uuid,uuid,text,bigint)',
      'apply_subscription_core_auto_assignments(text,uuid,uuid,boolean)',
      -- Migration 0716: the authority marker and compatibility guards,
      -- resolvers and deferred check are owner-only.
      'stamp_subscription_authority_inserted_at()',
      'keep_subscription_authority_inserted_at()',
      'subscription_authority_compat_entry_valid(jsonb)',
      'guard_subscription_authority_compat()',
      'subscription_compat_turn_human(uuid,uuid)',
      'subscription_compat_v2_has_entry(jsonb,text)',
      'subscription_compat_receiver_source(uuid,uuid)',
      'subscription_compat_delivery_sources(uuid,uuid,uuid,uuid,text)',
      'subscription_compat_compaction_source(uuid,uuid)',
      'subscription_compat_scheduled_source(uuid,uuid)',
      'subscription_compat_carrier_sources(text,uuid,uuid,bigint)',
      'subscription_compat_carrier_state(text,uuid,uuid,bigint)',
      'subscription_compat_record(text,text,uuid,uuid,bigint)',
      'subscription_compat_expected(text,timestamptz,uuid,text,uuid,bigint,text)',
      'subscription_compat_carrier_expected(text,timestamptz,text,uuid,uuid,bigint)',
      'subscription_compat_enter_scope(uuid,uuid)',
      'subscription_compat_leave_scope(text[])',
      'subscription_compat_effective(text,text,uuid,uuid,bigint)',
      'enforce_subscription_authority_compat()',
      -- Migration 0717: the fences' helpers are owner-only.
      'subscription_v2_copy_matches(jsonb,jsonb)',
      'subscription_scheduled_firing_v2(uuid,uuid,uuid,bigint)',
      'subscription_personal_entry_serviceable(uuid,jsonb)',
      'subscription_scheduled_run_personal_entries(uuid,uuid,uuid)'
    ] LOOP
      IF to_regprocedure('opengeni_subscription_internal.' || routine_signature) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE EXECUTE ON FUNCTION opengeni_subscription_internal.%s FROM %I',
          routine_signature, ${literal(role)}
        );
      END IF;
    END LOOP;
    -- The drained cutover uses private routines: no previous binary remains.
    -- Migration 0751 gives the plan-change and auto-assignment trigger
    -- functions provider-free names.
    FOREACH routine_signature IN ARRAY ARRAY[
      'subscription_codex_cutover_v1_active()',
      'seed_subscription_codex_cutover()',
      'record_subscription_core_plan_change()',
      'keep_subscription_codex_cutover_identity()',
      'auto_assign_subscription_core_workspace()',
      'auto_assign_subscription_core_personal_workspace()'
    ] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE EXECUTE ON FUNCTION opengeni_private.%s FROM %I',
          routine_signature,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    -- This exact content-free repair inventory shares the existing global
    -- wake dispatcher's authority. Converge custom-role and migrate-then-
    -- provision installs without opening a generic owner/posture exception.
    IF to_regprocedure('opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid)') IS NOT NULL THEN
      EXECUTE format('ALTER FUNCTION opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid) OWNER TO %I',
        (SELECT pg_get_userbyid(proowner) FROM pg_proc
          WHERE oid = 'opengeni_private.claim_session_workflow_wakes(integer)'::regprocedure));
      REVOKE ALL ON FUNCTION opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid) FROM PUBLIC;
      EXECUTE format('GRANT EXECUTE ON FUNCTION opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid) TO %I', ${literal(role)});
    END IF;
    IF to_regprocedure('opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)') IS NOT NULL THEN
      EXECUTE format('ALTER FUNCTION opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid) OWNER TO %I',
        (SELECT pg_get_userbyid(proowner) FROM pg_proc
          WHERE oid = 'opengeni_private.claim_session_workflow_wakes(integer)'::regprocedure));
      REVOKE ALL ON FUNCTION opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid) FROM PUBLIC;
      EXECUTE format('GRANT EXECUTE ON FUNCTION opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid) TO %I', ${literal(role)});
    END IF;
    FOREACH routine_signature IN ARRAY ARRAY[
      'opengeni_private.list_subscription_plan_maintenance_accounts(integer)',
      'opengeni_private.subscription_plan_free_anniversary(timestamp with time zone,timestamp with time zone)',
      'opengeni_private.list_exhausted_scheduled_tasks(integer)',
      'opengeni_private.list_scheduled_task_schedule_reconciliations(integer)',
      format('%I.scheduled_task_is_exhausted(uuid)', ${literal(schema)})
    ] LOOP
      IF to_regprocedure(routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', routine_signature);
        EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    -- Read-only maintenance work checks (0730, 0732) carry exactly the authority of
    -- the claim each one previews: same owner, no PUBLIC, runtime EXECUTE.
    DECLARE
      work_probe record;
    BEGIN
      FOR work_probe IN
        SELECT * FROM (VALUES
          ('opengeni_private.session_workflow_wakes_due_v1()',
            'opengeni_private.claim_session_workflow_wakes(integer)'),
          ('opengeni_private.automatic_session_title_fanout_due_v1()',
            'opengeni_private.claim_automatic_session_title_fanout_v1(integer)'),
          ('opengeni_private.knowledge_index_due_v1(text,integer)',
            format('%I.knowledge_index_claim(text,integer,integer)', ${literal(schema)})),
          ('opengeni_private.site_auth_maintenance_due_v1(bigint)',
            'opengeni_private.claim_site_auth_maintenance(bigint,integer)'),
          ('opengeni_private.sandbox_lease_reaper_due_v1()',
            'opengeni_private.reap_sandbox_leases(bigint,bigint,bigint,bigint)'),
          ('opengeni_private.sandbox_idle_checkpoint_due_v1(bigint)',
            'opengeni_private.list_idle_checkpoint_candidates(integer,bigint)'),
          ('opengeni_private.browser_deadline_checkpoint_due_v1()',
            'opengeni_private.list_browser_deadline_checkpoints(integer)'),
          ('opengeni_private.session_system_update_outbox_due_v1()',
            'opengeni_private.claim_session_system_update_outbox_v2(integer)'),
          ('opengeni_private.session_list_snapshots_expired_v1()',
            'opengeni_private.reap_expired_session_list_snapshots(integer)'),
          ('opengeni_private.connected_command_reconciliation_due_v1()',
            'opengeni_private.claim_connected_machine_background_commands(uuid,integer,bigint,timestamp with time zone)'),
          ('opengeni_private.connected_command_output_release_due_v1()',
            'opengeni_private.claim_connected_command_output_releases(uuid,integer,bigint,timestamp with time zone)'),
          ('opengeni_private.terminal_retained_processes_due_v1()',
            'opengeni_private.claim_terminal_retained_processes(uuid,integer,bigint)'),
          ('opengeni_private.sandbox_ended_epoch_blockers_due_v1()',
            'opengeni_private.list_sandbox_ended_epoch_blockers(integer)'),
          ('opengeni_private.sandbox_checkpoint_artifact_gc_due_v1(bigint)',
            'opengeni_private.claim_sandbox_checkpoint_artifacts(uuid,integer,bigint)')
        ) AS probes(signature, claim)
      LOOP
        IF to_regprocedure(work_probe.signature) IS NOT NULL
          AND to_regprocedure(work_probe.claim) IS NOT NULL THEN
          EXECUTE format('ALTER FUNCTION %s OWNER TO %I', work_probe.signature,
            (SELECT pg_get_userbyid(proowner) FROM pg_proc
              WHERE oid = to_regprocedure(work_probe.claim)));
          EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC', work_probe.signature);
          EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO %I', work_probe.signature, ${literal(role)});
        END IF;
      END LOOP;
    END;
    IF to_regclass('opengeni_private.session_import_batches') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.session_import_batches FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.session_import_batches FROM %I',
        (SELECT string_agg(quote_ident(attname),',') FROM pg_attribute
          WHERE attrelid='opengeni_private.session_import_batches'::regclass AND attnum>0 AND NOT attisdropped),
        ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.session_import_batches FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.modal_inventory_read_capabilities') IS NOT NULL THEN
      -- Inventory is the only capability mint. Reprovisioning must repair
      -- accidental table and column grants, never expose its private ledger.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.modal_inventory_read_capabilities FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (backend_pid, transaction_id, data_schema) ON TABLE opengeni_private.modal_inventory_read_capabilities FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.modal_inventory_read_capabilities FROM PUBLIC;
      REVOKE ALL (backend_pid, transaction_id, data_schema) ON TABLE opengeni_private.modal_inventory_read_capabilities FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.list_live_modal_sandbox_leases() FROM PUBLIC;
      IF to_regprocedure('opengeni_private.list_pending_modal_provider_creates()') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION opengeni_private.list_pending_modal_provider_creates() FROM PUBLIC;
      END IF;
      IF to_regprocedure('opengeni_private.list_stale_compute_sandbox_enrollments(uuid)') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION opengeni_private.list_stale_compute_sandbox_enrollments(uuid) FROM PUBLIC;
      END IF;
    END IF;
    IF to_regclass('opengeni_private.modal_native_origin_read_capabilities') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.modal_native_origin_read_capabilities FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.modal_native_origin_read_capabilities FROM %I',
        (SELECT string_agg(quote_ident(attname), ',') FROM pg_attribute
          WHERE attrelid='opengeni_private.modal_native_origin_read_capabilities'::regclass AND attnum>0 AND NOT attisdropped), ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.modal_native_origin_read_capabilities FROM PUBLIC;
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.modal_native_origin_read_capabilities FROM PUBLIC',
        (SELECT string_agg(quote_ident(attname), ',') FROM pg_attribute
          WHERE attrelid='opengeni_private.modal_native_origin_read_capabilities'::regclass AND attnum>0 AND NOT attisdropped));
    END IF;
    IF to_regclass('opengeni_private.sandbox_recovery_rollout') IS NOT NULL THEN
      -- Migration may precede this role's creation. Converge only read access;
      -- runtime identities and PUBLIC never receive recovery activation writes.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.sandbox_recovery_rollout FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (singleton, consent_enabled, release_evidence) ON TABLE opengeni_private.sandbox_recovery_rollout FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.sandbox_recovery_rollout FROM PUBLIC;
      REVOKE ALL (singleton, consent_enabled, release_evidence) ON TABLE opengeni_private.sandbox_recovery_rollout FROM PUBLIC;
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.sandbox_recovery_rollout TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.credit_promotion_policy_revisions') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.credit_promotion_policy_revisions FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.credit_promotion_policy_revisions FROM PUBLIC;
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.credit_promotion_policy_revisions TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.subscription_plan_catalog_revisions') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.subscription_plan_catalog_revisions FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.subscription_plan_catalog_revisions FROM PUBLIC;
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.subscription_plan_catalog_revisions TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.verified_signup_trial_switch_revisions') IS NOT NULL THEN
      -- Read-only for the operator gauge. Only the owner-only audited setter
      -- appends revisions; runtime identities and PUBLIC never write them.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.verified_signup_trial_switch_revisions FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.verified_signup_trial_switch_revisions FROM PUBLIC;
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.verified_signup_trial_switch_revisions TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.managed_auth_new_signups_switch_revisions') IS NOT NULL THEN
      -- Read-only so the API can decide each sign-up. Only the owner-only
      -- audited setter appends revisions; runtime identities and PUBLIC never write them.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.managed_auth_new_signups_switch_revisions FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.managed_auth_new_signups_switch_revisions FROM PUBLIC;
      EXECUTE format('GRANT SELECT ON TABLE opengeni_private.managed_auth_new_signups_switch_revisions TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.organization_usage_read_capabilities') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.organization_usage_read_capabilities FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.organization_usage_read_capabilities FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.organization_usage_summary(uuid,timestamptz,timestamptz,text,uuid,boolean) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.organization_model_usage_summary(uuid,timestamptz,timestamptz,uuid)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.organization_model_usage_summary(uuid,timestamptz,timestamptz,uuid) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.visible_workspace_insights_model_fact_rows(uuid,timestamptz,timestamptz,text,text,uuid,uuid)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.visible_workspace_insights_model_fact_rows(uuid,timestamptz,timestamptz,text,text,uuid,uuid) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.complete_workspace_insights_usage_projection(uuid,timestamptz,timestamptz,text[])') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.complete_workspace_insights_usage_projection(uuid,timestamptz,timestamptz,text[]) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.workspace_insights_amount_fact_rows(uuid,timestamptz,timestamptz,text,text,uuid,uuid)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.workspace_insights_amount_fact_rows(uuid,timestamptz,timestamptz,text,text,uuid,uuid) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.private_scheduled_task_summaries(uuid,uuid,text,uuid,timestamptz,integer)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.private_scheduled_task_summaries(uuid,uuid,text,uuid,timestamptz,integer) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.pause_private_scheduled_task(uuid,uuid,text,uuid) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.insights_scoped_usage_rows(uuid,uuid,timestamptz,timestamptz,text,uuid[],boolean)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.insights_scoped_usage_rows(uuid,uuid,timestamptz,timestamptz,text,uuid[],boolean) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.insights_scoped_calls_rows(uuid,uuid,timestamptz,timestamptz,jsonb,timestamptz,uuid,integer,uuid[],boolean) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.insights_raw_amount_inputs(uuid,uuid,timestamptz,timestamptz) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.insights_usage_payer(text,text), opengeni_private.insights_usage_filter(jsonb,jsonb) FROM PUBLIC;
    END IF;
    IF to_regprocedure('opengeni_private.insights_site_usage(uuid,uuid,timestamptz,timestamptz,text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.insights_site_usage(uuid,uuid,timestamptz,timestamptz,text) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.site_session_cancellation_capabilities') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.site_session_cancellation_capabilities FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.site_session_cancellation_capabilities FROM %I',
        (SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) FROM pg_attribute
          WHERE attrelid='opengeni_private.site_session_cancellation_capabilities'::regclass AND attnum>0 AND NOT attisdropped), ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.site_session_cancellation_capabilities FROM PUBLIC;
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.site_session_cancellation_capabilities FROM PUBLIC',
        (SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) FROM pg_attribute
          WHERE attrelid='opengeni_private.site_session_cancellation_capabilities'::regclass AND attnum>0 AND NOT attisdropped));
      REVOKE ALL ON FUNCTION opengeni_private.begin_site_session_cancellation(uuid,uuid,uuid,uuid),
        opengeni_private.end_site_session_cancellation(uuid) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.usage_allowance_capabilities') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.usage_allowance_capabilities FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (backend_pid,transaction_id,data_schema,account_id,workspace_id) ON TABLE opengeni_private.usage_allowance_capabilities FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.usage_allowance_capabilities FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.usage_maintenance_due') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.usage_maintenance_due FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (data_schema,kind,workspace_id,source_id,due_at,account_id,seen_membership_revision,membership_ready) ON TABLE opengeni_private.usage_maintenance_due FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.usage_maintenance_due FROM PUBLIC;
      REVOKE ALL (data_schema,kind,workspace_id,source_id,due_at,account_id,seen_membership_revision,membership_ready) ON TABLE opengeni_private.usage_maintenance_due FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.usage_allowance_membership_changes') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.usage_allowance_membership_changes FROM %I', ${literal(role)});
      EXECUTE format('REVOKE ALL (data_schema,account_id,revision,changed_at) ON TABLE opengeni_private.usage_allowance_membership_changes FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.usage_allowance_membership_changes FROM PUBLIC;
      REVOKE ALL (data_schema,account_id,revision,changed_at) ON TABLE opengeni_private.usage_allowance_membership_changes FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.session_file_attachments') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.session_file_attachments, opengeni_private.session_file_read_capabilities FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.session_file_attachments, opengeni_private.session_file_read_capabilities FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.session_file_read_allowed(uuid,uuid,uuid), opengeni_private.accept_session_file_attachments(uuid,uuid,uuid,uuid,text,uuid[]), opengeni_private.read_session_file_attachments(uuid,uuid,uuid,integer,uuid[],jsonb) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.sandbox_file_publications') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.sandbox_file_publications FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.sandbox_file_publications FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.record_sandbox_file_publication(uuid,uuid,uuid,uuid) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.list_sandbox_file_publications(uuid,uuid,jsonb) FROM PUBLIC;
      IF to_regprocedure('opengeni_private.file_private_to_another(uuid,uuid,uuid)') IS NOT NULL THEN
        REVOKE ALL ON FUNCTION opengeni_private.file_private_to_another(uuid,uuid,uuid) FROM PUBLIC;
      END IF;
    END IF;
    IF to_regclass('opengeni_private.artifact_catalog_pins') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.artifact_catalog_pins FROM %I', ${literal(role)});
      -- Table revocation does not remove column ACLs. Reconcile every current
      -- column for both the runtime and PUBLIC, including future additions.
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.artifact_catalog_pins FROM %I',
        (SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) FROM pg_attribute
          WHERE attrelid='opengeni_private.artifact_catalog_pins'::regclass AND attnum>0 AND NOT attisdropped),
        ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.artifact_catalog_pins FROM PUBLIC;
      EXECUTE format('REVOKE ALL (%s) ON TABLE opengeni_private.artifact_catalog_pins FROM PUBLIC',
        (SELECT string_agg(quote_ident(attname),',' ORDER BY attnum) FROM pg_attribute
          WHERE attrelid='opengeni_private.artifact_catalog_pins'::regclass AND attnum>0 AND NOT attisdropped));
      REVOKE ALL ON FUNCTION opengeni_private.update_artifact_pin(uuid,uuid,text,text,boolean),
        opengeni_private.list_artifact_pins(uuid,uuid),
        opengeni_private.list_sandbox_file_publications_pinned(uuid,uuid,jsonb) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.slack_file_upload_operations') IS NOT NULL THEN
      -- Ordinary RLS repositories own the upload CAS, not owner capabilities.
      -- Never allow deletion/truncation to erase its durable completion fence.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.slack_file_upload_operations FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.slack_file_upload_operations FROM PUBLIC;
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE opengeni_private.slack_file_upload_operations TO %I', ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.guard_slack_file_upload_operation() FROM %I', ${literal(schema)}, ${literal(role)});
      EXECUTE format('REVOKE ALL ON FUNCTION %I.guard_slack_file_upload_operation() FROM PUBLIC', ${literal(schema)});
    END IF;
    IF to_regclass('opengeni_private.scheduled_slack_bot_messages') IS NOT NULL THEN
      -- Prepared scheduled bot posts are reachable only through their two
      -- capabilities, so a saved destination can never be rewritten directly.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.scheduled_slack_bot_messages FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.scheduled_slack_bot_messages FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.prepare_scheduled_slack_bot_message(uuid,uuid,uuid,uuid,uuid,integer,text,text,text) FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.read_scheduled_slack_bot_message(uuid,uuid,uuid,uuid) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.organization_signup_use_cases') IS NOT NULL THEN
      -- A signup answer is reachable only through its record capability, so a
      -- stored answer can be neither rewritten nor read for another tenant.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.organization_signup_use_cases FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.organization_signup_use_cases FROM PUBLIC;
      REVOKE ALL ON FUNCTION opengeni_private.record_organization_signup_use_case(uuid,text,text) FROM PUBLIC;
    END IF;
    IF to_regclass('opengeni_private.organization_signup_current_use_cases') IS NOT NULL THEN
      -- The person's current signup answer (1007): ordinary row access under
      -- FORCE RLS to the tenant, never DELETE or schema authority.
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.organization_signup_current_use_cases FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.organization_signup_current_use_cases FROM PUBLIC;
      EXECUTE format('GRANT SELECT, INSERT, UPDATE ON TABLE opengeni_private.organization_signup_current_use_cases TO %I', ${literal(role)});
    END IF;
    IF to_regclass('opengeni_private.organization_slack_bot_access') IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON TABLE opengeni_private.organization_slack_bot_access FROM %I', ${literal(role)});
      REVOKE ALL ON TABLE opengeni_private.organization_slack_bot_access FROM PUBLIC;
      REVOKE ALL ON FUNCTION
        opengeni_private.set_organization_slack_bot_access(uuid,uuid,uuid,text,boolean),
        opengeni_private.read_organization_slack_bot_access(uuid,uuid,uuid),
        opengeni_private.list_organization_slack_bots(uuid,uuid),
        opengeni_private.prepare_organization_slack_bot_message(uuid,uuid,uuid,uuid,uuid,integer,uuid,bigint,text,text,text),
        opengeni_private.read_organization_slack_bot_message(uuid,uuid,uuid,uuid) FROM PUBLIC;
      -- Selected-workspace access arrived after the base organization bot
      -- table. Historical schema provisioning must use the installed routine
      -- inventory, not migration receipts (upgrade fixtures withhold bodies).
      FOREACH routine_signature IN ARRAY ARRAY[
        'set_slack_bot_workspace_access(uuid,uuid,uuid,text,boolean,uuid[])',
        'read_slack_bot_workspace_access(uuid,uuid,uuid)'
      ] LOOP
        IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
          EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM PUBLIC', routine_signature);
        END IF;
      END LOOP;
    END IF;
    FOREACH routine_signature IN ARRAY ARRAY[
      'set_promotion_decision(uuid,text,text,text,jsonb,text,bigint)',
      'set_promotion_enforcement(boolean,text,text,boolean)',
      'evaluate_promotion_abuse(uuid)',
      'set_promotion_detector_mode(text,text)',
      'set_free_credit_signup_cutoff(timestamptz,text,text,bigint)',
      'set_seat_exempt_email_domains(text[],text,text,bigint)',
      'seat_exempt_email_domains()',
      'seat_exempt_subject(text,text[])',
      'seat_exempt_invitation(text,text,text[])',
      'set_signup_network_velocity(jsonb,text,text,bigint)',
      'evaluate_signup_network_velocity(uuid)',
      'signup_network_velocity_settings(text)',
      'evaluate_signup_denied_network(uuid)',
      'record_signup_owner_session_networks(text,uuid,text)',
      'capture_flagged_owner_session_networks(text,uuid)',
      'capture_all_flagged_owner_session_networks(text)',
      'signup_network_session_hash(text,text)',
      'signup_network_exact_unit(text)',
      'wake_teams_route_for_session_event()',
      'sync_usage_maintenance_due()',
      'arm_usage_allowances_for_membership()',
      'read_sender_connection(uuid,uuid,uuid,text)',
      'validate_mcp_account_bindings(jsonb,jsonb)',
      'fence_mcp_account_bindings()',
      'guard_mcp_operation_immutable()',
      'mcp_operation_command_scoped(jsonb,text,jsonb)',
      'guard_workspace_owned_skill_head_delete()',
      'guard_workspace_owned_skill_history_delete()'
    ] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM PUBLIC', routine_signature);
        EXECUTE format('REVOKE ALL ON FUNCTION opengeni_private.%s FROM %I', routine_signature, ${literal(role)});
      END IF;
    END LOOP;
    EXECUTE format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA opengeni_private REVOKE EXECUTE ON FUNCTIONS FROM %I',
      owner_role,
      ${literal(role)}
    );
    IF to_regprocedure('opengeni_private.personal_resource_delegation_capability_active(text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION
        opengeni_private.personal_resource_delegation_capability_active(text)
        FROM PUBLIC;
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.personal_resource_delegation_capability_active(text) TO %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.scheduled_personal_resource_capability_active(text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION
        opengeni_private.scheduled_personal_resource_capability_active(text)
        FROM PUBLIC;
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.scheduled_personal_resource_capability_active(text) TO %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.vault_authority_capability_active(text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION
        opengeni_private.vault_authority_capability_active(text)
        FROM PUBLIC;
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.vault_authority_capability_active(text) TO %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE opengeni_private.vault_authority_capabilities FROM %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.session_variable_set_attachments_protocol_v1_active()') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION
        opengeni_private.session_variable_set_attachments_protocol_v1_active()
        FROM PUBLIC;
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.session_variable_set_attachments_protocol_v1_active() TO %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.scoped_compute_capability_active(text)') IS NOT NULL THEN
      REVOKE ALL ON FUNCTION opengeni_private.scoped_compute_capability_active(text) FROM PUBLIC;
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.scoped_compute_capability_active(text) TO %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE opengeni_private.scoped_compute_capabilities FROM %I',
        ${literal(role)}
      );
    END IF;
    -- The automatic-title migration helper and policy trigger deliberately
    -- retain role-scoped EXECUTE for pre-policy startup/readiness
    -- compatibility. Both are SECURITY INVOKER and PUBLIC remains revoked; RLS
    -- and the private-table ACL deny app-role enqueue writes, while PostgreSQL
    -- refuses direct trigger calls, so neither grant conveys data authority.
    IF to_regclass('opengeni_private.automatic_session_title_fanout_outbox_v1') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE ALL PRIVILEGES ON TABLE opengeni_private.automatic_session_title_fanout_outbox_v1 FROM %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.enqueue_automatic_session_title_fanout_v1(uuid,uuid,uuid,uuid)') IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.enqueue_automatic_session_title_fanout_v1(uuid, uuid, uuid, uuid) TO %I',
        ${literal(role)}
      );
    END IF;
    -- Global cross-workspace artifact workers are separate capabilities. Never
    -- let the generic tenant-scoped app role inherit them from the historical
    -- blanket grant of already-installed helpers.
    IF to_regprocedure('opengeni_private.claim_editable_artifact_live_outbox(text,integer,integer,name)') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.claim_editable_artifact_live_outbox(text, integer, integer, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.mark_editable_artifact_live_outbox_published(text, text, integer, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.renew_editable_artifact_live_outbox(text, text, integer, integer, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.retry_editable_artifact_live_outbox(text, text, integer, integer, text, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.dead_letter_editable_artifact_live_outbox(text, text, integer, text, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.release_editable_artifact_live_outbox(text, text, integer, name) FROM %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.claim_editable_artifact_materializations(text,integer,integer,name)') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.claim_editable_artifact_materializations(text, integer, integer, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.renew_editable_artifact_materialization(uuid, uuid, text, text, text, integer, integer, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.succeed_editable_artifact_materialization(uuid, uuid, text, text, text, integer, text, text, text, bigint, text, text, timestamptz, name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.fail_editable_artifact_materialization(uuid, uuid, text, text, text, integer, text, name) FROM %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.claim_editable_artifact_conversions(text,integer,integer,name)') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.claim_editable_artifact_conversions(text, integer, integer, name) FROM %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.consume_editable_artifact_live_ticket(text,name)') IS NOT NULL THEN
      EXECUTE format(
        'REVOKE EXECUTE ON FUNCTION opengeni_private.resolve_editable_artifact_ticket_data_schema(name) FROM %I',
        ${literal(role)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.put_editable_artifact_live_ticket(text, uuid, uuid, text, text, text, text, text, text, text, text, integer, text, boolean, integer, timestamptz, timestamptz, name) TO %I',
        ${literal(role)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.consume_editable_artifact_live_ticket(text, name) TO %I',
        ${literal(role)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.cleanup_expired_editable_artifact_live_tickets(integer, name) TO %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure('opengeni_private.authorize_editable_artifact_actor(uuid,uuid,text,text,text,text,text,text,integer,text,text,name)') IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION opengeni_private.authorize_editable_artifact_actor(uuid, uuid, text, text, text, text, text, text, integer, text, text, name) TO %I',
        ${literal(role)}
      );
    END IF;
    IF to_regprocedure(format('%I.subscription_effective_settings(uuid,uuid)', ${literal(schema)})) IS NOT NULL THEN
      EXECUTE format(
        'GRANT EXECUTE ON FUNCTION %I.subscription_effective_settings(uuid,uuid) TO %I',
        ${literal(schema)}, ${literal(role)}
      );
    END IF;
    FOREACH routine_signature IN ARRAY ARRAY[
      'complete_temporal_schedule_connector_cleanup(uuid,uuid)',
      'upgrade_temporal_schedule_connector_cleanup(uuid,uuid,text,uuid,text,jsonb,uuid)',
      'complete_workspace_temporal_connector_cleanups(uuid,uuid)'
    ] LOOP
      IF to_regprocedure('opengeni_private.' || routine_signature) IS NOT NULL THEN
        EXECUTE format(
          'REVOKE ALL ON FUNCTION opengeni_private.%s FROM PUBLIC',
          routine_signature
        );
        EXECUTE format(
          'GRANT EXECUTE ON FUNCTION opengeni_private.%s TO %I',
          routine_signature,
          ${literal(role)}
        );
      END IF;
    END LOOP;
    -- Migration 2014: the Postgres orchestrator's job queue (pg-boss) lives in
    -- <schema>_jobs (opengeni_jobs for public). Its tables are not
    -- tenant-scoped; the runtime role gets DML and EXECUTE and owns nothing.
    IF EXISTS (
      SELECT 1 FROM pg_namespace WHERE nspname = ${literal(orchestratorJobsSchema(schema))}
    ) THEN
      EXECUTE format('GRANT USAGE ON SCHEMA %I TO %I', ${literal(orchestratorJobsSchema(schema))}, ${literal(role)});
      EXECUTE format('REVOKE CREATE ON SCHEMA %I FROM %I', ${literal(orchestratorJobsSchema(schema))}, ${literal(role)});
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA %I TO %I',
        ${literal(orchestratorJobsSchema(schema))}, ${literal(role)}
      );
      EXECUTE format(
        'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA %I TO %I',
        ${literal(orchestratorJobsSchema(schema))}, ${literal(role)}
      );
      EXECUTE format(
        'GRANT USAGE ON TYPE %I.job_state TO %I',
        ${literal(orchestratorJobsSchema(schema))}, ${literal(role)}
      );
    END IF;
  END IF;
  -- A trigger fires its function whatever the writing role holds; EXECUTE
  -- would only let the runtime role attach it to a table of its own
  -- (migrations 1968 and 1989). Last, so no grant above restores it, and over
  -- the same functions as 1989: every trigger function the owner of sessions
  -- owns in the data schema and the opengeni_ schemas, including one a later
  -- migration created with PUBLIC's default grant, and
  -- ensure_workspace_session_activity_revision, which only the activity
  -- revision trigger calls, as the owner. Extension members are left alone.
  FOR routine_signature IN
    SELECT p.oid::pg_catalog.regprocedure::text
    FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE p.proowner = (
        SELECT c.relowner FROM pg_catalog.pg_class c
        WHERE c.relname = 'sessions'
          AND c.relnamespace = pg_catalog.to_regnamespace(pg_catalog.quote_ident(${literal(schema)}))
      )
      AND (n.nspname = ${literal(schema)} OR n.nspname LIKE 'opengeni\\_%')
      AND (p.prorettype IN ('pg_catalog.trigger'::pg_catalog.regtype,
          'pg_catalog.event_trigger'::pg_catalog.regtype)
        OR p.oid = pg_catalog.to_regprocedure(
          'opengeni_private.ensure_workspace_session_activity_revision(text,uuid,uuid)'))
      AND NOT EXISTS (
        SELECT 1 FROM pg_catalog.pg_depend d
        WHERE d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass
          AND d.objid = p.oid AND d.deptype = 'e'
      )
  LOOP
    EXECUTE format('REVOKE EXECUTE ON FUNCTION %s FROM PUBLIC, %I',
      routine_signature, ${literal(role)});
  END LOOP;
END $$;
`);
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

function identifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function literal(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function databaseUrlFor(value: string, database: string): string {
  const url = new URL(value);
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
  const adminUrl =
    process.env.OPENGENI_MIGRATIONS_DATABASE_URL ??
    process.env.OPENGENI_DATABASE_ADMIN_URL ??
    process.env.OPENGENI_DATABASE_URL;
  if (!adminUrl) {
    throw new Error(
      "OPENGENI_MIGRATIONS_DATABASE_URL, OPENGENI_DATABASE_ADMIN_URL, or OPENGENI_DATABASE_URL is required",
    );
  }
  const result = await provisionRoles(adminUrl, {
    ...(process.env.OPENGENI_DB_SCHEMA?.trim()
      ? { targetSchema: process.env.OPENGENI_DB_SCHEMA.trim() }
      : {}),
  });
  console.log(JSON.stringify(result, null, 2));
}

if (import.meta.main) await runProvisionRolesCli();
