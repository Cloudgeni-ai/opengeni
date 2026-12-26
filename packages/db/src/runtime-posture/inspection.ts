import { sql } from "drizzle-orm";
import type { Database } from "../database";
import {
  type RoleRelationshipCatalogRow,
  classifyRoleRelationships,
  roleRelationshipsCatalogQuery,
} from "../role-relationships";
import {
  readMissingRuntimeAccess,
  readRuntimeAccessContract,
  runtimeAccessNewerThanThisBinary,
  untrustedRuntimeAccessContract,
} from "./access-contract";
import { RETIRING_FEATURE_TABLES } from "./retiring-features";
import {
  RETIRED_POLICY_ENTRIES,
  RETIRED_ROUTINE_ENTRIES,
  RETIRED_TRIGGER_ENTRIES,
  SUBSCRIPTION_PROVIDER_CUTOVER_MIGRATIONS,
  SUBSCRIPTION_RENAMED_RELATIONS,
} from "./subscription-objects";
import { RUNTIME_UPDATE_COLUMNS } from "./tables";
import type {
  RuntimeDatabaseIdentity,
  RuntimeDatabasePosture,
  RuntimeDatabasePostureOptions,
  RuntimeRoutinePosture,
} from "./types";

export class RuntimeDatabasePostureError extends Error {
  readonly violations: readonly string[];

  constructor(violations: readonly string[]) {
    super(`Runtime database posture check failed: ${violations.join("; ")}`);
    this.name = "RuntimeDatabasePostureError";
    this.violations = violations;
  }
}

/** Posture/configuration mismatches cannot heal through connection backoff. */
export function isRetryableRuntimeDatabaseStartupError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (current instanceof RuntimeDatabasePostureError) return false;
    const code = (current as Error & { code?: unknown }).code;
    // PostgreSQL authentication, missing database, permission, and schema errors.
    // Network failures and server-starting states retain the existing retry path.
    if (
      typeof code === "string" &&
      ["28P01", "28000", "3D000", "42501", "42P01", "42703"].includes(code)
    ) {
      return false;
    }
    current = current.cause;
  }
  return true;
}

type IdentityRow = {
  current_user: string;
  session_user: string;
  database_owner: string;
  can_connect_database: boolean;
  can_create_in_database: boolean;
  row_security: string;
  rolcanlogin: boolean;
  rolsuper: boolean;
  rolinherit: boolean;
  rolcreaterole: boolean;
  rolcreatedb: boolean;
  rolreplication: boolean;
  rolbypassrls: boolean;
};

function resultRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) {
    return result as T[];
  }
  const rows = (result as { rows?: unknown } | null)?.rows;
  if (Array.isArray(rows)) {
    return rows as T[];
  }
  throw new Error("Runtime database posture query returned an unsupported result shape");
}

export function sorted(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => a.localeCompare(b));
}

export function difference(left: ReadonlySet<string>, right: ReadonlySet<string>): string[] {
  return sorted([...left].filter((value) => !right.has(value)));
}

/** The part of a standalone posture read only from schema, privilege and role catalogs. */
type RuntimeCatalogPosture = Pick<
  RuntimeDatabasePosture,
  | "memberships"
  | "schemas"
  | "ownedSchemas"
  | "ownedRelations"
  | "tables"
  | "privateTables"
  | "targetRoutines"
  | "privateRoutines"
  | "subscriptionOwnerRoutines"
  | "missingRuntimeAccess"
>;

/**
 * The catalog part of the latest standalone inspection and the catalog
 * fingerprint it was read under. One per readiness check: repeated probes
 * re-read the catalogs only when the fingerprint changed.
 */
export type RuntimeDatabaseCatalogPostureCache = {
  entry?: { key: string; catalog: RuntimeCatalogPosture };
};

export function createRuntimeDatabaseCatalogPostureCache(): RuntimeDatabaseCatalogPostureCache {
  return {};
}

/**
 * Identifies every catalog row the standalone catalog inspection can depend
 * on, in the inspection's own snapshot. Any DDL, GRANT, REVOKE, ownership,
 * RLS, policy, trigger, role or membership change writes a new version of
 * one of these rows (a new xmin), adds one or removes one, so it changes the
 * fingerprint: each catalog contributes its row count and the sum of a hash
 * of each row's identity and xmin. Roles are read through pg_roles (the
 * application role cannot read pg_authid), so their whole row is hashed.
 * The settings and role that privilege and RLS answers depend on are part of
 * it too; search_path because routine signatures print type names relative
 * to it.
 *
 * Temporary relations and their types are left out: the inspection never
 * reads them, and other sessions create them all the time. Rows the
 * inspection does not need (indexes, other schemas) only make the
 * fingerprint change more often than necessary, never miss a change.
 * Privilege helpers can see catalog changes newer than the snapshot; such a
 * change is in the next inspection's snapshot, so it changes that
 * fingerprint and the catalogs are read again.
 */
const RUNTIME_CATALOG_FINGERPRINT = sql.raw(`
  select md5(concat_ws('|',
    current_user, current_setting('row_security'), current_setting('search_path'),
    (select count(*) || ':' || coalesce(sum(hashint8extended((c.oid::bigint << 32) | c.xmin::text::bigint, 0)), 0)
      from pg_catalog.pg_class c where c.relpersistence <> 't'),
    (select count(*) || ':' || coalesce(sum(hashint8extended((t.oid::bigint << 32) | t.xmin::text::bigint, 0)), 0)
      from pg_catalog.pg_type t join pg_catalog.pg_namespace n on n.oid = t.typnamespace
      where n.nspname !~ '^pg_(toast_)?temp_'),
    (select count(*) || ':' || coalesce(sum(hashint8extended((n.oid::bigint << 32) | n.xmin::text::bigint, 0)), 0)
      from pg_catalog.pg_namespace n),
    (select count(*) || ':' || coalesce(sum(hashint8extended((p.oid::bigint << 32) | p.xmin::text::bigint, 0)), 0)
      from pg_catalog.pg_proc p),
    (select count(*) || ':' || coalesce(sum(hashint8extended((pol.oid::bigint << 32) | pol.xmin::text::bigint, 0)), 0)
      from pg_catalog.pg_policy pol),
    (select count(*) || ':' || coalesce(sum(hashint8extended((t.oid::bigint << 32) | t.xmin::text::bigint, 0)), 0)
      from pg_catalog.pg_trigger t),
    (select count(*) || ':' || coalesce(sum(hashint8extended((i.inhrelid::bigint << 32) | i.xmin::text::bigint, i.inhparent::bigint)), 0)
      from pg_catalog.pg_inherits i),
    (select count(*) || ':' || coalesce(sum(hashint8extended((a.attrelid::bigint << 32) | a.xmin::text::bigint, a.attnum)), 0)
      from pg_catalog.pg_attribute a where a.attacl is not null),
    (select count(*) || ':' || coalesce(sum(hashint8extended((d.objid::bigint << 32) | d.xmin::text::bigint, d.refobjid::bigint)), 0)
      from pg_catalog.pg_depend d where d.refclassid = 'pg_catalog.pg_proc'::regclass),
    (select count(*) || ':' || coalesce(sum(hashtextextended(m::text || ':' || m.xmin::text, 0)), 0)
      from pg_catalog.pg_auth_members m),
    (select count(*) || ':' || coalesce(sum(hashtextextended(r::text, 0)), 0)
      from pg_catalog.pg_roles r)
  )) as fingerprint
`);

/**
 * Whether the declared rights can be read and count. With row_security off the
 * read would fail; the setting itself is refused.
 */
function runtimeAccessContractCounts(
  catalog: Pick<RuntimeDatabasePosture, "tables" | "privateTables">,
  identity: Pick<RuntimeDatabaseIdentity, "currentUser" | "rowSecurity">,
): boolean {
  return (
    identity.rowSecurity.toLowerCase() === "on" &&
    untrustedRuntimeAccessContract(catalog, identity.currentUser) === null
  );
}

async function inspectRuntimeCatalogPostureUnlessUnchanged(
  tx: Database,
  targetSchema: string,
  identity: RuntimeDatabaseIdentity,
  cache: RuntimeDatabaseCatalogPostureCache | undefined,
): Promise<RuntimeCatalogPosture> {
  if (!cache) return await inspectRuntimeCatalogPosture(tx, targetSchema, identity);
  const fingerprint = resultRows<{ fingerprint: string }>(
    await tx.execute(RUNTIME_CATALOG_FINGERPRINT),
  )[0]?.fingerprint;
  if (!fingerprint) {
    throw new Error("Runtime database posture could not fingerprint the catalogs");
  }
  const key = `${targetSchema}\u0000${fingerprint}`;
  if (cache.entry?.key === key) return structuredClone(cache.entry.catalog);
  const catalog = await inspectRuntimeCatalogPosture(tx, targetSchema, identity);
  cache.entry = { key, catalog: structuredClone(catalog) };
  return catalog;
}

/**
 * Inspect PostgreSQL catalogs plus one value-free global activation predicate; no tenant content.
 * With `catalogCache`, the standalone catalog queries run again only when the
 * catalog fingerprint changed since the cached inspection; identity,
 * activation predicates, retired objects, cutover receipts and declared access
 * are always read live.
 */
export async function inspectRuntimeDatabasePosture(
  db: Database,
  options: RuntimeDatabasePostureOptions,
  catalogCache?: RuntimeDatabaseCatalogPostureCache,
): Promise<RuntimeDatabasePosture> {
  const targetSchema = options.targetSchema?.trim() || "public";

  return await db.transaction(
    async (tx) => {
      const identityRows = resultRows<
        IdentityRow & {
          variable_set_cutover_present: boolean;
          codex_cutover_activation_present: boolean;
          receipt_reader_present: boolean;
          retiring_subscription_present: boolean;
          retiring_variable_sets_present: boolean;
        }
      >(
        await tx.execute(sql`
          select
            current_user::text as current_user,
            session_user::text as session_user,
            pg_get_userbyid(d.datdba)::text as database_owner,
            has_database_privilege(current_user, d.oid, 'CONNECT') as can_connect_database,
            has_database_privilege(current_user, d.oid, 'CREATE') as can_create_in_database,
            current_setting('row_security')::text as row_security,
            r.rolcanlogin,
            r.rolsuper,
            r.rolinherit,
            r.rolcreaterole,
            r.rolcreatedb,
            r.rolreplication,
            r.rolbypassrls,
            to_regprocedure('opengeni_private.session_variable_set_attachments_protocol_v1_active()')
              is not null as variable_set_cutover_present,
            to_regprocedure('opengeni_private.subscription_codex_cutover_v1_active()')
              is not null as codex_cutover_activation_present,
            to_regprocedure('opengeni_private.subscription_provider_cutover_committed(text)')
              is not null as receipt_reader_present,
            exists (
              select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = ${targetSchema} and c.relkind in ('r', 'p')
                and c.relname in (
                  select jsonb_array_elements_text(${JSON.stringify(RETIRING_FEATURE_TABLES.subscription)}::jsonb)
                )
            ) as retiring_subscription_present,
            exists (
              select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
              where n.nspname = ${targetSchema} and c.relkind in ('r', 'p')
                and c.relname in (
                  select jsonb_array_elements_text(${JSON.stringify(RETIRING_FEATURE_TABLES.variableSets)}::jsonb)
                )
            ) as retiring_variable_sets_present
          from pg_roles r
          join pg_database d on d.datname = current_database()
          where r.rolname = current_user
        `),
      );
      const identity = identityRows[0];
      if (!identity) {
        throw new Error("Runtime database posture could not resolve the current PostgreSQL role");
      }

      const mappedIdentity: RuntimeDatabaseIdentity = {
        currentUser: identity.current_user,
        sessionUser: identity.session_user,
        databaseOwner: identity.database_owner,
        canConnectDatabase: identity.can_connect_database,
        canCreateInDatabase: identity.can_create_in_database,
        rowSecurity: identity.row_security,
        canLogin: identity.rolcanlogin,
        superuser: identity.rolsuper,
        inherit: identity.rolinherit,
        createRole: identity.rolcreaterole,
        createDatabase: identity.rolcreatedb,
        replication: identity.rolreplication,
        bypassRls: identity.rolbypassrls,
      };

      const sessionVariableSetAttachmentsCutoverPresent =
        identity.variable_set_cutover_present === true;
      const retiringFeatureTablesPresent = {
        subscription: identity.retiring_subscription_present,
        variableSets: identity.retiring_variable_sets_present,
      };
      // Cheap and by name: read live, also for scoped topology.
      const retiredSubscriptionObjects = await inspectRetiredSubscriptionObjects(tx, targetSchema);
      const subscriptionCodexCutoverActivationPresent =
        identity.codex_cutover_activation_present === true;
      // The receipt is read through its boolean readiness function only:
      // committed_at is never read as a date ('-infinity' for Codex).
      const subscriptionProviderCutoverReceipts =
        identity.receipt_reader_present === true
          ? resultRows<{ provider: string }>(
              await tx.execute(sql`select provider from jsonb_array_elements_text(${JSON.stringify(
                Object.keys(SUBSCRIPTION_PROVIDER_CUTOVER_MIGRATIONS),
              )}::jsonb) provider
                where opengeni_private.subscription_provider_cutover_committed(provider)
                order by provider`),
            ).map((row) => row.provider)
          : [];

      // Scoped/embedded topology deliberately leaves ownership and isolation to
      // the host. Prove the connection identity is coherent, but do not impose
      // the standalone opengeni_app object/grant contract on the host's role.
      const catalog =
        options.rlsStrategy === "scoped"
          ? {
              memberships: [],
              schemas: [],
              ownedSchemas: [],
              ownedRelations: [],
              tables: [],
              privateTables: [],
              targetRoutines: [],
              privateRoutines: [],
            }
          : await inspectRuntimeCatalogPostureUnlessUnchanged(
              tx,
              targetSchema,
              mappedIdentity,
              catalogCache,
            );
      // Rows are not catalog rows, so the fingerprint does not cover them. An
      // object this binary knows needs no row, so only a few are read.
      const newer = runtimeAccessNewerThanThisBinary(catalog, targetSchema);
      const runtimeAccessDeclarations =
        newer.length > 0 && runtimeAccessContractCounts(catalog, mappedIdentity)
          ? await readRuntimeAccessContract(tx, newer)
          : [];
      return {
        identity: mappedIdentity,
        memberships: catalog.memberships,
        schemas: catalog.schemas,
        ownedSchemas: catalog.ownedSchemas,
        ownedRelations: catalog.ownedRelations,
        tables: catalog.tables,
        privateTables: catalog.privateTables,
        targetRoutines: catalog.targetRoutines,
        privateRoutines: catalog.privateRoutines,
        runtimeAccessDeclarations,
        ...("missingRuntimeAccess" in catalog
          ? { missingRuntimeAccess: catalog.missingRuntimeAccess }
          : {}),
        ...("subscriptionOwnerRoutines" in catalog
          ? { subscriptionOwnerRoutines: catalog.subscriptionOwnerRoutines }
          : {}),
        sessionVariableSetAttachmentsCutoverPresent,
        retiredSubscriptionObjects,
        subscriptionCodexCutoverActivationPresent,
        subscriptionProviderCutoverReceipts,
        retiringFeatureTablesPresent,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

async function inspectRetiredSubscriptionObjects(
  tx: Database,
  targetSchema: string,
): Promise<string[]> {
  // Migration 0751: any retired subscription object still present (a
  // dropped one, or the Codex name of a renamed one) means the drained
  // retirement migration has not run. Read from the catalogs by name (no
  // schema privilege needed); a routine counts by name, so an unexpected
  // overload is reported too. Byte order, as
  // retiredSubscriptionObjectDescriptions lists them.
  return resultRows<{ object: string }>(
    await tx.execute(sql`
      select object from (
      select 'routine ' || n.nspname || '.' || p.proname || '('
        || pg_catalog.oidvectortypes(p.proargtypes) || ')' as object
      from pg_catalog.pg_proc p
      join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      join jsonb_to_recordset(${JSON.stringify(
        RETIRED_ROUTINE_ENTRIES.map(({ schema, signature }) => ({
          schema_name: schema === "target" ? targetSchema : schema,
          routine_name: signature.slice(0, signature.indexOf("(")),
        })),
      )}::jsonb) as retired(schema_name text, routine_name text)
        on retired.schema_name = n.nspname and retired.routine_name = p.proname
      union all
      select 'policy ' || c.relname || '.' || pol.polname
      from pg_catalog.pg_policy pol
      join pg_catalog.pg_class c on c.oid = pol.polrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      join jsonb_to_recordset(${JSON.stringify(
        RETIRED_POLICY_ENTRIES,
      )}::jsonb) as retired("table" text, policy text)
        on retired."table" = c.relname and retired.policy = pol.polname
      where n.nspname = ${targetSchema}
      union all
      select 'trigger ' || c.relname || '.' || t.tgname
      from pg_catalog.pg_trigger t
      join pg_catalog.pg_class c on c.oid = t.tgrelid
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      join jsonb_to_recordset(${JSON.stringify(
        RETIRED_TRIGGER_ENTRIES,
      )}::jsonb) as retired("table" text, "trigger" text)
        on retired."table" = c.relname and retired."trigger" = t.tgname
      where n.nspname = ${targetSchema} and not t.tgisinternal
      union all
      select 'relation ' || n.nspname || '.' || c.relname
      from pg_catalog.pg_class c
      join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      join jsonb_to_recordset(${JSON.stringify(
        SUBSCRIPTION_RENAMED_RELATIONS.map(({ schema, from }) => ({
          schema_name: schema,
          relation_name: from,
        })),
      )}::jsonb) as retired(schema_name text, relation_name text)
        on retired.schema_name = n.nspname and retired.relation_name = c.relname
      where c.relkind in ('r', 'p', 'v', 'm', 'f')
      ) retired_objects
      order by object collate "C"
    `),
  ).map((row) => row.object);
}

async function inspectRuntimeCatalogPosture(
  tx: Database,
  targetSchema: string,
  identity: RuntimeDatabaseIdentity,
): Promise<RuntimeCatalogPosture> {
  const relationshipRows = resultRows<RoleRelationshipCatalogRow>(
    await tx.execute(sql.raw(roleRelationshipsCatalogQuery("current_user"))),
  );
  const memberships = classifyRoleRelationships(relationshipRows).unsafeRelationships;

  const schemas = resultRows<{
    name: string;
    owner: string;
    usage: boolean;
    create: boolean;
  }>(
    await tx.execute(sql`
      select
        n.nspname::text as name,
        pg_get_userbyid(n.nspowner)::text as owner,
        has_schema_privilege(current_user, n.oid, 'USAGE') as usage,
        has_schema_privilege(current_user, n.oid, 'CREATE') as create
      from pg_namespace n
      where n.nspname in (${targetSchema}, 'opengeni_private')
      order by n.nspname
    `),
  );

  const ownedSchemas = resultRows<{ name: string }>(
    await tx.execute(sql`
      select n.nspname::text as name
      from pg_namespace n
      join pg_roles r on r.oid = n.nspowner
      where r.rolname = current_user
        and n.nspname <> 'information_schema'
        and n.nspname !~ '^pg_'
      order by n.nspname
    `),
  ).map((row) => row.name);

  const ownedRelations = resultRows<{ name: string }>(
    await tx.execute(sql`
      select (n.nspname || '.' || c.relname)::text as name
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_roles r on r.oid = c.relowner
      where r.rolname = current_user
        and c.relkind in ('r', 'p', 'S', 'v', 'm', 'f')
        and n.nspname <> 'information_schema'
        and n.nspname !~ '^pg_'
      order by n.nspname, c.relname
    `),
  ).map((row) => row.name);

  // Inspect both namespaces together: their catalog and privilege probes
  // are identical.
  const tableRows = resultRows<{
    private_schema: boolean;
    name: string;
    owner: string;
    rls_enabled: boolean;
    rls_forced: boolean;
    rls_active: boolean;
    policy_count: number;
    artifact_outbox_dispatcher_policy: boolean;
    artifact_materializer_policy: boolean;
    can_select: boolean;
    can_insert: boolean;
    can_update: boolean;
    can_delete: boolean;
    can_truncate: boolean;
    can_references: boolean;
    can_trigger: boolean;
    column_privileges: string[];
    update_columns: string[] | null;
    column_rights: Record<string, string[]> | null;
    extra_privileges: string[];
    has_inheritance: boolean;
  }>(
    await tx.execute(sql`
      select
        (n.nspname = 'opengeni_private') as private_schema,
        c.relname::text as name,
        pg_get_userbyid(c.relowner)::text as owner,
        c.relrowsecurity as rls_enabled,
        c.relforcerowsecurity as rls_forced,
        row_security_active(c.oid) as rls_active,
        coalesce(policies.policy_count, 0) as policy_count,
        coalesce(policies.artifact_outbox_dispatcher_policy, false) as artifact_outbox_dispatcher_policy,
        coalesce(policies.artifact_materializer_policy, false) as artifact_materializer_policy,
        has_table_privilege(current_user, c.oid, 'SELECT') as can_select,
        has_table_privilege(current_user, c.oid, 'INSERT') as can_insert,
        has_table_privilege(current_user, c.oid, 'UPDATE') as can_update,
        has_table_privilege(current_user, c.oid, 'DELETE') as can_delete,
        has_table_privilege(current_user, c.oid, 'TRUNCATE') as can_truncate,
        has_table_privilege(current_user, c.oid, 'REFERENCES') as can_references,
        has_table_privilege(current_user, c.oid, 'TRIGGER') as can_trigger,
        exists(select 1 from pg_inherits i where i.inhrelid = c.oid or i.inhparent = c.oid) as has_inheritance,
        ARRAY(
          SELECT DISTINCT acl.privilege_type FROM aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl
          WHERE acl.privilege_type NOT IN ('SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER')
            AND CASE WHEN acl.grantee = 0 THEN true ELSE pg_has_role(current_user, acl.grantee, 'USAGE') END
          ORDER BY acl.privilege_type
        ) AS extra_privileges,
        -- Same answer as has_any_column_privilege(current_user, c.oid, privilege):
        -- the table-level privilege, or that privilege on a live user column.
        -- A column without its own ACL grants nothing beyond the table, so only
        -- columns with an ACL need a check. has_any_column_privilege reads every
        -- column through the catalog cache, which on a fresh connection loads
        -- thousands of pg_attribute rows one by one on each readiness probe.
        ARRAY(SELECT privilege FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) privilege
          WHERE has_table_privilege(current_user, c.oid, privilege)
            OR EXISTS (SELECT 1 FROM unnest(column_acls.attnums) attnum
              WHERE has_column_privilege(current_user, c.oid, attnum, privilege))) as column_privileges,
        -- Only for the few tables with a column-limited UPDATE contract.
        CASE WHEN c.relname IN (${sql.join(
          Object.keys(RUNTIME_UPDATE_COLUMNS).map((name) => sql`${name}`),
          sql`, `,
        )}) THEN ARRAY(SELECT a.attname::text FROM pg_attribute a
          WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
            AND has_column_privilege(current_user, c.oid, a.attnum, 'UPDATE')
          ORDER BY a.attname) END as update_columns,
        -- Rights held on some columns only, with those columns.
        CASE WHEN column_acls.attnums IS NOT NULL THEN (
          SELECT jsonb_object_agg(held.privilege, held.columns) FROM (
            SELECT privilege, jsonb_agg(a.attname ORDER BY a.attname) AS columns
            FROM unnest(ARRAY['SELECT','INSERT','UPDATE','REFERENCES']) privilege
              JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = ANY (column_acls.attnums)
            WHERE NOT has_table_privilege(current_user, c.oid, privilege)
              AND has_column_privilege(current_user, c.oid, a.attnum, privilege)
            GROUP BY privilege
          ) held
        ) END as column_rights
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      left join (
        select polrelid, count(*)::int as policy_count,
          bool_or(polname = 'editable_artifact_outbox_dispatcher') as artifact_outbox_dispatcher_policy,
          bool_or(polname = 'editable_artifact_materializer_owner') as artifact_materializer_policy
        from pg_policy group by polrelid
      ) policies on policies.polrelid = c.oid
      left join (
        select attrelid, array_agg(attnum) as attnums
        from pg_attribute
        where attnum > 0 and not attisdropped and attacl is not null
        group by attrelid
      ) column_acls on column_acls.attrelid = c.oid
      where n.nspname in (${targetSchema}, 'opengeni_private')
        and c.relkind in ('r', 'p')
      order by c.relname, n.nspname
    `),
  );
  const tables = tableRows
    .filter((row) => !row.private_schema || targetSchema === "opengeni_private")
    .map((row) => ({
      name: row.name,
      owner: row.owner,
      rlsEnabled: row.rls_enabled,
      rlsForced: row.rls_forced,
      rlsActive: row.rls_active,
      policyCount: row.policy_count,
      artifactOutboxDispatcherPolicy: row.artifact_outbox_dispatcher_policy,
      artifactMaterializerPolicy: row.artifact_materializer_policy,
      select: row.can_select,
      insert: row.can_insert,
      update: row.can_update,
      delete: row.can_delete,
      truncate: row.can_truncate,
      references: row.can_references,
      trigger: row.can_trigger,
      columnPrivileges: row.column_privileges,
      updateColumns: row.update_columns ?? undefined,
      ...(row.column_rights ? { columnRights: row.column_rights } : {}),
      extraPrivileges: row.extra_privileges,
      hasInheritance: row.has_inheritance,
    }));

  const privateTables = tableRows
    .filter((row) => row.private_schema)
    .map((row) => ({
      name: row.name,
      owner: row.owner,
      rlsEnabled: row.rls_enabled,
      rlsForced: row.rls_forced,
      rlsActive: row.rls_active,
      policyCount: row.policy_count,
      select: row.can_select,
      insert: row.can_insert,
      update: row.can_update,
      delete: row.can_delete,
      truncate: row.can_truncate,
      references: row.can_references,
      trigger: row.can_trigger,
      ...(row.extra_privileges?.length ? { extraPrivileges: row.extra_privileges } : {}),
      columnPrivileges: row.column_privileges,
      ...(row.column_rights ? { columnRights: row.column_rights } : {}),
      hasInheritance: row.has_inheritance,
    }));

  // A lateral ACL probe lets PostgreSQL memoize equal (ACL, owner) pairs
  // within this statement. Read the catalog tuple, not a privilege helper:
  // those helpers can observe newer grants than our repeatable-read snapshot.
  // Both schemas can hold one signature, so the order ends on a unique key;
  // without it, ties come back in plan order.
  const routineRows = resultRows<{
    private_schema: boolean;
    name: string;
    owner: string;
    can_execute: boolean;
    public_execute: boolean;
    security_definer: boolean;
    trigger_callable: boolean;
    has_dependents: boolean;
    extension_member: boolean;
    configuration: string[] | null;
  }>(
    await tx.execute(sql`
      select
        (n.nspname = 'opengeni_private') as private_schema,
        (p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')')::text as name,
        pg_get_userbyid(p.proowner)::text as owner,
        has_function_privilege(current_user, p.oid, 'EXECUTE') as can_execute,
        coalesce(public_acl.public_execute, false) as public_execute,
        p.prosecdef as security_definer,
        (p.prorettype in ('pg_catalog.trigger'::regtype, 'pg_catalog.event_trigger'::regtype)
          or exists(select 1 from pg_trigger t where t.tgfoid = p.oid)) as trigger_callable,
        exists(select 1 from pg_depend d where d.refclassid = 'pg_catalog.pg_proc'::regclass and d.refobjid = p.oid) as has_dependents,
        exists(select 1 from pg_depend d where d.classid = 'pg_catalog.pg_proc'::regclass and d.objid = p.oid and d.deptype = 'e') as extension_member,
        p.proconfig as configuration
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
      left join lateral (
        select true as public_execute
        from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
        limit 1
      ) public_acl on true
      where n.nspname in (${targetSchema}, 'opengeni_private')
        and p.prokind in ('f', 'p')
      order by p.proname, pg_catalog.oidvectortypes(p.proargtypes), n.nspname, p.oid
    `),
  );
  const targetRoutines = routineRows
    .filter((row) => !row.private_schema || targetSchema === "opengeni_private")
    .map((row) => ({
      name: row.name,
      owner: row.owner,
      execute: row.can_execute,
      publicExecute: row.public_execute,
      securityDefiner: row.security_definer,
      triggerCallable: row.trigger_callable,
      hasDependents: row.has_dependents,
      extensionMember: row.extension_member,
      configuration: row.configuration,
    }))
    .sort((left, right) => left.name.localeCompare(right.name));

  const privateRoutines = routineRows
    .filter((row) => row.private_schema)
    .map((row) => ({
      name: row.name,
      owner: row.owner,
      execute: row.can_execute,
      publicExecute: row.public_execute,
      securityDefiner: row.security_definer,
      triggerCallable: row.trigger_callable,
      hasDependents: row.has_dependents,
      extensionMember: row.extension_member,
      configuration: row.configuration,
    }));

  const subscriptionOwnerRoutines = resultRows<RuntimeRoutinePosture>(
    await tx.execute(sql`
      select (p.proname || '(' || pg_catalog.oidvectortypes(p.proargtypes) || ')')::text as name,
        pg_get_userbyid(p.proowner)::text as owner,
        (has_function_privilege(current_user, p.oid, 'EXECUTE')
          or has_schema_privilege(current_user, n.oid, 'USAGE')
          or has_schema_privilege(current_user, n.oid, 'CREATE')) as execute,
        coalesce(public_acl.public_execute, false) as "publicExecute",
        p.prosecdef as "securityDefiner", p.proconfig as configuration
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      left join lateral (
        select true as public_execute
        from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
        where acl.grantee = 0 and acl.privilege_type = 'EXECUTE'
        limit 1
      ) public_acl on true
      where n.nspname = 'opengeni_subscription_internal' and p.prokind = 'f'
      order by p.proname, pg_catalog.oidvectortypes(p.proargtypes), p.oid
    `),
  );
  return {
    memberships,
    schemas,
    ownedSchemas,
    ownedRelations,
    tables,
    privateTables,
    targetRoutines,
    privateRoutines,
    subscriptionOwnerRoutines,
    // The fingerprint covers this too: a declaration and its grant are one
    // step, so a right goes missing only through a catalog change.
    missingRuntimeAccess: runtimeAccessContractCounts({ tables, privateTables }, identity)
      ? await readMissingRuntimeAccess(tx, { privateRoutines })
      : [],
  };
}
