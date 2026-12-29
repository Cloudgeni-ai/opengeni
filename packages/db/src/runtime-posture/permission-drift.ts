import { type SQL, sql } from "drizzle-orm";
import type { Database } from "../database";
import { orchestratorJobsSchema } from "../orchestrator-jobs";
import { DECLARED_PRIVATE_ROUTINES } from "./declarations";
import { runtimeRequiresPrivateRoutineExecute } from "./routine-privileges";
import type { RuntimePermissionDrift, RuntimeRoutinePosture } from "./types";

// Permissions of the runtime role that the strict contract doesn't judge:
// ones this release uses but the contract doesn't require, and ones beyond what
// role provisioning gives. Neither decides whether a process may start. Extra
// ones are normal on the older servers of a rolling upgrade, whose release
// still withholds what the newer one grants.

// Provisioning grants every private routine and then takes back the withheld
// ones. These are declared owner-internal, but it doesn't take them back.
const PROVISIONED_OWNER_INTERNAL_ROUTINES = new Set([
  "backfill_product_lifecycle_facts(text, integer)",
  "claude_subscription_pool_protocol_v1_active()",
  "human_input_secret_save_targets(jsonb, uuid, uuid)",
  "human_input_secret_target_reachable(jsonb, jsonb, text, uuid)",
  "plan_general_balance(uuid)",
  "plan_period_usage(plan_credit_periods, timestamp with time zone)",
  "subscription_plan_definition(text)",
  "vault_item_origin_after_write(vault_items, bigint, uuid, text)",
  "vault_item_origins_used(jsonb, uuid[])",
  "vault_secure_answer_matches(jsonb, vault_items)",
  "vault_turn_context(uuid, uuid, uuid, uuid)",
]);

/**
 * Reads the drift for `role`, a SQL expression for its name. Every lookup goes
 * by OID from the catalogs, so a missing or unusual object yields no row
 * instead of an error that would end the inspection's transaction. CASE guards
 * the privilege functions, which fail on an object of another kind.
 */
export async function inspectRuntimePermissionDrift(
  tx: Database,
  role: SQL,
  targetSchema: string,
  privateRoutines: readonly RuntimeRoutinePosture[],
): Promise<RuntimePermissionDrift> {
  const jobs = orchestratorJobsSchema(targetSchema);
  const rows = (await tx.execute(sql`
    with relation as (
      select c.oid, c.relname::text as name, c.relkind, c.relacl, n.nspname::text as schema
      from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname in (${targetSchema}, 'opengeni_private', ${jobs})
        and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
    ), routine as (
      select p.oid, p.proname::text as name, p.proacl, n.nspname::text as schema,
        pg_catalog.oidvectortypes(p.proargtypes)::text as arguments
      from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname in (${targetSchema}, 'opengeni_private', ${jobs}, 'opengeni_host_export')
    ), schema as (
      select n.oid, n.nspname::text as name, n.nspacl from pg_namespace n
      where n.nspname in (${targetSchema}, 'opengeni_private', ${jobs}, 'opengeni_host_export')
    )
    select 'missing' as kind, 'runtime role lacks USAGE on sequence ' || name as finding
      from relation
      where schema = ${targetSchema} and name = 'site_host_generation_seq'
        and case when relkind = 'S' then not has_sequence_privilege(${role}, oid, 'USAGE') else false end
    union all
    select 'missing', format('runtime role lacks EXECUTE on routine %s.%s(%s)', schema, name, arguments)
      from routine
      where (schema, name, arguments) in (
          (${targetSchema}, 'preference_registry_lock_heads', 'uuid[]'),
          ('opengeni_private', 'continue_session_waiting_work_v1', 'uuid, uuid, uuid'))
        and not has_function_privilege(${role}, oid, 'EXECUTE')
    union all
    select 'missing', format('runtime role lacks %s on private table %s', privilege, name)
      from relation cross join unnest(array['SELECT', 'INSERT', 'UPDATE']) privilege
      where schema = 'opengeni_private' and name = 'organization_signup_current_use_cases'
        and case when relkind in ('r', 'p') then not has_table_privilege(${role}, oid, privilege) else false end
    union all
    select 'unexpected', 'runtime role holds CREATE on schema ' || name
      from schema where name = ${jobs} and has_schema_privilege(${role}, oid, 'CREATE')
    union all
    select 'unexpected', format('runtime role holds %s on table %s.%s', privilege, schema, name)
      from relation cross join unnest(array['TRUNCATE', 'REFERENCES', 'TRIGGER']) privilege
      where schema = ${jobs}
        and case when relkind in ('r', 'p') then has_table_privilege(${role}, oid, privilege) else false end
    union all
    select 'unexpected', format('runtime role holds UPDATE on sequence %s.%s', schema, name)
      from relation
      where case when relkind = 'S' then has_sequence_privilege(${role}, oid, 'UPDATE') else false end
    union all
    select 'unexpected', 'runtime role holds USAGE on schema ' || name
      from schema where name = 'opengeni_host_export' and has_schema_privilege(${role}, oid, 'USAGE')
    union all
    select 'unexpected', format('runtime role holds EXECUTE on routine %s.%s(%s)', schema, name, arguments)
      from routine
      where schema = 'opengeni_host_export' and has_function_privilege(${role}, oid, 'EXECUTE')
    union all
    select 'unexpected', format('runtime role can grant %s on %s to others', acl.privilege_type, object.name)
      from (
        select format('%s.%s', schema, name) as name, relacl as acl from relation
        union all select format('%s.%s(%s)', schema, name, arguments), proacl from routine
        union all select 'schema ' || name, nspacl from schema
      ) object
      cross join lateral aclexplode(object.acl) acl
      where acl.is_grantable and acl.grantee = (select oid from pg_roles where rolname = ${role})
    union all
    select 'unexpected', format('runtime role gets %s on future %s%s', acl.privilege_type,
        case d.defaclobjtype when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions'
          when 'T' then 'types' when 'n' then 'schemas' else 'objects' end,
        coalesce(' in schema ' || n.nspname, ''))
      from pg_default_acl d
      left join pg_namespace n on n.oid = d.defaclnamespace
      cross join lateral aclexplode(d.defaclacl) acl
      where (d.defaclnamespace = 0 or n.nspname in (select name from schema))
        and acl.grantee = (select oid from pg_roles where rolname = ${role})
        and not (d.defaclobjtype = 'S' and n.nspname is not distinct from ${targetSchema}::name
          and acl.privilege_type in ('USAGE', 'SELECT') and not acl.is_grantable)
    order by 1, 2
  `)) as unknown as { kind: "missing" | "unexpected"; finding: string }[];
  const withheld = privateRoutines
    .filter(
      (routine) =>
        routine.execute &&
        routine.triggerCallable !== true &&
        DECLARED_PRIVATE_ROUTINES.has(routine.name) &&
        !runtimeRequiresPrivateRoutineExecute(routine) &&
        !PROVISIONED_OWNER_INTERNAL_ROUTINES.has(routine.name),
    )
    .map((routine) => `runtime role holds EXECUTE on withheld private routine ${routine.name}`);
  const findings = (kind: "missing" | "unexpected") => [
    ...new Set(rows.filter((row) => row.kind === kind).map((row) => row.finding)),
  ];
  return { missing: findings("missing"), unexpected: [...withheld, ...findings("unexpected")] };
}
