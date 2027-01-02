import { type SQL, sql } from "drizzle-orm";
import type { Database } from "../database";
import { orchestratorJobsSchema } from "../orchestrator-jobs";
import { nestedPostgresMessage, nestedPostgresSqlState } from "../persistence-errors";
import { DECLARED_PRIVATE_ROUTINES } from "./declarations";
import { runtimeRequiresPrivateRoutineExecute } from "./routine-privileges";
import type { RuntimePermissionDrift, RuntimeRoutinePosture } from "./types";

// Permissions of the runtime role that the strict contract doesn't judge:
// ones this release uses but the contract doesn't require, and ones beyond what
// role provisioning gives. Neither decides whether a process may start. Extra
// ones are normal on the older servers of a rolling upgrade, whose release
// still withholds what the newer one grants.

// Provisioning grants every private routine and then takes back the withheld
// ones. These are declared owner-internal, but it doesn't take them back. The
// value is whether the routine runs with its owner's rights.
const PROVISIONED_OWNER_INTERNAL_ROUTINES: ReadonlyMap<string, boolean> = new Map([
  ["backfill_product_lifecycle_facts(text, integer)", true],
  ["claude_subscription_pool_protocol_v1_active()", false],
  ["human_input_secret_save_targets(jsonb, uuid, uuid)", false],
  ["human_input_secret_target_reachable(jsonb, jsonb, text, uuid)", false],
  ["plan_general_balance(uuid)", false],
  ["plan_period_usage(plan_credit_periods, timestamp with time zone)", false],
  ["subscription_plan_definition(text)", false],
  ["vault_item_origin_after_write(vault_items, bigint, uuid, text)", false],
  ["vault_item_origins_used(jsonb, uuid[])", false],
  ["vault_secure_answer_matches(jsonb, vault_items)", false],
  ["vault_turn_context(uuid, uuid, uuid, uuid)", false],
]);

type DriftKind = keyof Pick<RuntimePermissionDrift, "missing" | "unexpected">;

const emptyDrift = (): RuntimePermissionDrift => ({ missing: [], unexpected: [], unread: [] });

/**
 * Runs one report query in a savepoint. A catalog or privilege function that
 * the role may not use must not end the inspection that decides whether the
 * process starts, so the database's refusal is returned as unread. A lost
 * connection still throws.
 */
async function readFindings(tx: Database, kind: DriftKind, query: SQL) {
  const drift = emptyDrift();
  try {
    const rows = (await tx.transaction(
      async (savepoint) => await savepoint.execute(query),
    )) as unknown as { finding: string }[];
    drift[kind] = [...new Set(rows.map((row) => row.finding))];
  } catch (error) {
    const state = nestedPostgresSqlState(error);
    if (!state || /^(08|57P)/.test(state)) throw error;
    const reason = `${state} ${nestedPostgresMessage(error) ?? "query failed"}`;
    drift.unread = [{ kind, reason }];
  }
  return drift;
}

export function mergeRuntimePermissionDrift(
  ...parts: readonly RuntimePermissionDrift[]
): RuntimePermissionDrift {
  return {
    missing: parts.flatMap((part) => part.missing),
    unexpected: parts.flatMap((part) => part.unexpected),
    unread: parts.flatMap((part) => part.unread),
  };
}

function inspectedObjects(targetSchema: string, jobs: string): SQL {
  return sql`
    with relation as (
      select c.oid, c.relname::text as name, c.relkind, c.relacl, n.nspname::text as schema
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname in (${targetSchema}, 'opengeni_private', ${jobs})
        and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
    ), routine as (
      select p.oid, p.proname::text as name, p.proacl, n.nspname::text as schema,
        pg_catalog.oidvectortypes(p.proargtypes)::text as arguments
      from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
      where n.nspname in (${targetSchema}, 'opengeni_private', ${jobs}, 'opengeni_host_export')
    ), schema as (
      select n.oid, n.nspname::text as name, n.nspacl from pg_catalog.pg_namespace n
      where n.nspname in (${targetSchema}, 'opengeni_private', ${jobs}, 'opengeni_host_export')
    )`;
}

/**
 * Reads the drift of `role`, a SQL expression for its name, on the objects that
 * exist. Every lookup goes by OID from the catalogs, so a missing or unusual
 * object yields no row. CASE guards the privilege functions, which fail on an
 * object of another kind.
 */
export async function inspectRuntimeObjectPermissionDrift(
  tx: Database,
  role: SQL,
  targetSchema: string,
  privateRoutines: readonly RuntimeRoutinePosture[],
): Promise<RuntimePermissionDrift> {
  const jobs = orchestratorJobsSchema(targetSchema);
  const objects = inspectedObjects(targetSchema, jobs);
  const missing = await readFindings(
    tx,
    "missing",
    sql`${objects}
    select 'runtime role lacks USAGE on sequence ' || name as finding
      from relation
      where schema = ${targetSchema} and name = 'site_host_generation_seq'
        and case when relkind = 'S' then not pg_catalog.has_sequence_privilege(${role}, oid, 'USAGE') else false end
    union all
    select pg_catalog.format('runtime role lacks EXECUTE on routine %s.%s(%s)', schema, name, arguments)
      from routine
      where (schema, name, arguments) in (
          (${targetSchema}, 'preference_registry_lock_heads', 'uuid[]'),
          ('opengeni_private', 'continue_session_waiting_work_v1', 'uuid, uuid, uuid'))
        and not pg_catalog.has_function_privilege(${role}, oid, 'EXECUTE')
    union all
    select pg_catalog.format('runtime role lacks %s on private table %s', privilege, name)
      from relation cross join pg_catalog.unnest(array['SELECT', 'INSERT', 'UPDATE']) privilege
      where schema = 'opengeni_private' and name = 'organization_signup_current_use_cases'
        and case when relkind in ('r', 'p') then not pg_catalog.has_table_privilege(${role}, oid, privilege) else false end
    order by 1`,
  );
  // Provisioning gives no permission on a view, except the ordinary data ones
  // on everything in the jobs schema.
  const unexpected = await readFindings(
    tx,
    "unexpected",
    sql`${objects}
    select 'runtime role holds CREATE on schema ' || name as finding
      from schema where name in (${jobs}, 'opengeni_host_export')
        and pg_catalog.has_schema_privilege(${role}, oid, 'CREATE')
    union all
    select pg_catalog.format('runtime role holds %s on table %s.%s', privilege, schema, name)
      from relation cross join pg_catalog.unnest(array['TRUNCATE', 'REFERENCES', 'TRIGGER']) privilege
      where schema = ${jobs}
        and case when relkind in ('r', 'p', 'v', 'm')
          then pg_catalog.has_table_privilege(${role}, oid, privilege) else false end
    union all
    select pg_catalog.format('runtime role holds %s on view %s.%s', privilege, schema, name)
      from relation cross join pg_catalog.unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
        'REFERENCES', 'TRIGGER']) privilege
      where schema in (${targetSchema}, 'opengeni_private')
        and case when relkind in ('v', 'm') then pg_catalog.has_table_privilege(${role}, oid, privilege) else false end
        and not exists (
          select 1 from pg_catalog.pg_depend d
          where d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass::pg_catalog.oid and d.objid = relation.oid and d.deptype = 'e')
    union all
    select pg_catalog.format('runtime role holds UPDATE on sequence %s.%s', schema, name)
      from relation
      where case when relkind = 'S' then pg_catalog.has_sequence_privilege(${role}, oid, 'UPDATE') else false end
    union all
    select 'runtime role holds USAGE on schema ' || name
      from schema where name = 'opengeni_host_export' and pg_catalog.has_schema_privilege(${role}, oid, 'USAGE')
    union all
    select pg_catalog.format('runtime role holds EXECUTE on routine %s.%s(%s)', schema, name, arguments)
      from routine
      where schema = 'opengeni_host_export' and pg_catalog.has_function_privilege(${role}, oid, 'EXECUTE')
    union all
    select pg_catalog.format('runtime role can grant %s on %s to others', acl.privilege_type, object.name)
      from (
        select pg_catalog.format('%s.%s', schema, name) as name, relacl as acl from relation
        union all select pg_catalog.format('%s.%s(%s)', schema, name, arguments), proacl from routine
        union all select 'schema ' || name, nspacl from schema
      ) object
      cross join lateral pg_catalog.aclexplode(object.acl) acl
      where acl.is_grantable and acl.grantee = (select oid from pg_catalog.pg_roles where rolname = ${role})
    order by 1`,
  );
  const withheld = privateRoutines
    .filter(
      (routine) =>
        routine.execute &&
        routine.triggerCallable !== true &&
        DECLARED_PRIVATE_ROUTINES.has(routine.name) &&
        !runtimeRequiresPrivateRoutineExecute(routine) &&
        (routine.publicExecute ||
          PROVISIONED_OWNER_INTERNAL_ROUTINES.get(routine.name) !== routine.securityDefiner),
    )
    .map((routine) => `runtime role holds EXECUTE on withheld private routine ${routine.name}`);
  return mergeRuntimePermissionDrift(
    missing,
    { ...emptyDrift(), unexpected: withheld },
    unexpected,
  );
}

/**
 * Reads what `role` would get on objects created later. Entries of a role that
 * can't create anything in Opengeni's schemas have no effect there, and any
 * login can add them for itself, so they aren't reported.
 */
export async function inspectRuntimeDefaultPrivilegeDrift(
  tx: Database,
  role: SQL,
  targetSchema: string,
): Promise<RuntimePermissionDrift> {
  return await readFindings(
    tx,
    "unexpected",
    sql`${inspectedObjects(targetSchema, orchestratorJobsSchema(targetSchema))}
    select pg_catalog.format('runtime role gets %s on future %s%s created by %s', acl.privilege_type,
        case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions'
          when 'T' then 'types' when 'n' then 'schemas' else 'objects' end,
        coalesce(' in schema ' || n.nspname::text, ''), pg_catalog.pg_get_userbyid(d.defaclrole)) as finding
      from pg_catalog.pg_default_acl d
      left join pg_catalog.pg_namespace n on n.oid = d.defaclnamespace
      cross join lateral pg_catalog.aclexplode(d.defaclacl) acl
      where exists (
          select 1 from schema
          where (d.defaclnamespace = 0::pg_catalog.oid or schema.oid = d.defaclnamespace)
            and pg_catalog.has_schema_privilege(d.defaclrole, schema.oid, 'CREATE'))
        and acl.grantee = (select oid from pg_catalog.pg_roles where rolname = ${role})
        and not (d.defaclobjtype = 'S' and n.nspname is not distinct from ${targetSchema}::name
          and acl.privilege_type in ('USAGE', 'SELECT') and not acl.is_grantable)
      order by 1`,
  );
}
