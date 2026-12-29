import { readdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/postgres-js";
import type postgres from "postgres";
import { SQUASHED_MIGRATIONS } from "./migration-baseline";
import { orchestratorJobsSchema } from "./orchestrator-jobs";
import {
  ARTIFACT_CAPABILITY_ROUTINES,
  HOST_EXPORT_ROUTINES,
  JOB_QUEUE_OBJECTS,
} from "./provision-roles/capability-routines";
import { evaluateRuntimeDatabaseContract } from "./runtime-posture/contract";
import { withExactRuntimeGrants } from "./runtime-posture/granted-posture";
import { inspectRuntimeDatabasePosture } from "./runtime-posture/inspection";
import { RUNTIME_TABLE_PRIVILEGES } from "./runtime-posture/tables";
import * as databaseSchema from "./schema";

// Role provisioning on a database that a newer release has upgraded.
//
// Provisioning converges permissions to one release's own list: it revokes what
// that release doesn't know, and grants a whole schema's functions before
// taking back the ones it knows to withhold. An older release's list is wrong
// for a newer database both ways, so there it changes no permission and checks,
// before changing anything, that this release can run with the ones in place.

const SHIPPED_MIGRATIONS_DIRECTORY = join(dirname(fileURLToPath(import.meta.url)), "../drizzle");

/** Published once and later removed or renamed, so an old database may list them. */
const RETIRED_MIGRATIONS = [
  "0078_quarantine_credential_bearing_catalog_urls.sql",
  "0141_slack_bot_delete_idempotency.sql",
  "0315_human_confirmed_activation_resumed_generation.sql",
  "0659_session_archive_preference_snapshot_export.sql",
];

const NAMED_AT_MOST = 10;

function named(items: readonly string[], separator = ", "): string {
  const omitted = items.length - NAMED_AT_MOST;
  return (
    items.slice(0, NAMED_AT_MOST).join(separator) + (omitted > 0 ? ` and ${omitted} more` : "")
  );
}

/**
 * The applied migrations this release doesn't know, in order. Any one means a
 * newer release upgraded the database: file numbers can't tell, because a
 * migration often merges after one with a higher number.
 *
 * Returns none when Opengeni isn't installed yet, since provisioning may run
 * before the first migration. An installed database whose list can't be found
 * or read throws: guessing either way could change permissions wrongly or
 * leave them unset. Read under the upgrade lock, which migrations also hold.
 *
 * `schema` is null when the caller didn't say where the tables are. The list
 * is then looked up, and the result names the schema that holds it.
 */
export async function readNewerMigrations(
  sql: postgres.Sql,
  schema: string | null,
): Promise<{ newer: string[]; schema: string }> {
  // The catalog, not to_regclass(), which needs USAGE on the schema. Without a
  // named schema, only the owner of Opengeni's private schema counts, so no
  // other role can pass off a list of its own.
  const [found] = await sql<{ ledgers: string[]; installed: boolean }[]>`
    select
      array(
        select n.nspname::text from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.relname = 'schema_migrations' and c.relkind in ('r', 'p')
          and case when ${schema}::text is not null then n.nspname = ${schema}::text
            else c.relowner = (select nspowner from pg_namespace where nspname = 'opengeni_private')
              and exists(select 1 from pg_attribute a
                where a.attrelid = c.oid and a.attname = 'name' and not a.attisdropped)
            end
        order by 1
      ) as ledgers,
      exists(
        select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'opengeni_private'
        union all
        select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'opengeni_private'
      ) as installed`;
  const ledgers = found?.ledgers ?? [];
  const installed = found?.installed ?? false;
  if (ledgers.length === 0 && !installed) return { newer: [], schema: schema ?? "public" };

  const shipped = await readdir(SHIPPED_MIGRATIONS_DIRECTORY).catch(() => []);
  const known = new Set(shipped.filter((file) => file.endsWith(".sql")));
  if (known.size === 0) {
    throw new MigrationListError(
      `This installation of @opengeni/db is missing its migration files (${SHIPPED_MIGRATIONS_DIRECTORY}/*.sql). A host that bundles the package must keep its drizzle folder.`,
    );
  }
  for (const name of [...SQUASHED_MIGRATIONS, ...RETIRED_MIGRATIONS]) known.add(name);

  const applied: string[] = [];
  let best = { schema: schema ?? "public", known: -1, total: -1 };
  for (const ledger of ledgers) {
    try {
      const rows = await sql<{ name: string }[]>`
        select name from ${sql(ledger)}.schema_migrations order by name`;
      const names = rows.map((row) => row.name);
      // Another application's list can sit in a schema nobody named.
      const recognized = names.filter((name) => known.has(name)).length;
      if (schema === null && recognized === 0) continue;
      applied.push(...names);
      // More than one can count. Opengeni's own is the one that knows most.
      if (recognized > best.known || (recognized === best.known && names.length > best.total)) {
        best = { schema: ledger, known: recognized, total: names.length };
      }
    } catch (error) {
      throw new MigrationListError(
        `The applied migrations in "${ledger}".schema_migrations could not be read (${(error as Error).message}).`,
      );
    }
  }
  if (applied.length === 0 && installed) {
    throw new MigrationListError(
      schema === null
        ? "Opengeni is installed in this database, but its list of applied migrations was not found. Pass targetSchema, the schema that holds Opengeni's tables."
        : `Opengeni is installed in this database, but schema "${schema}" has no schema_migrations table that lists its migrations. Check the configured schema (OPENGENI_DB_SCHEMA or targetSchema).`,
    );
  }
  return {
    newer: [...new Set(applied)].filter((name) => !known.has(name)),
    schema: best.schema,
  };
}

export class MigrationListError extends Error {
  constructor(readonly problem: string) {
    super(
      `${problem} Without the list of applied migrations, role provisioning can't tell whether a newer release has upgraded this database. No role, password or permission was changed.`,
    );
    this.name = "MigrationListError";
  }
}

/** How the log and errors name the migrations, and the one harmless way to get here. */
function describeNewer(newer: readonly string[]): string {
  return `A newer Opengeni release has upgraded this database: it has ${newer.length} ${
    newer.length === 1 ? "migration" : "migrations"
  } this release doesn't know (${named(newer)}).`;
}

const LEFTOVER_NOTE =
  "If this already is the newest release, or none of these migrations belongs to a newer one, for example on a development database, delete their rows from schema_migrations.";

export function newerDatabaseNotice(newer: readonly string[]): string {
  return `${describeNewer(newer)} Existing Opengeni permissions were kept and none were added or removed. To bring them up to date, run the upgrade job of the newest release. ${LEFTOVER_NOTE}`;
}

/** A role this run would provision, by what this release needs it to do. */
export type ProvisionedRole = {
  role: string;
  needs: "app" | keyof typeof ARTIFACT_CAPABILITY_ROUTINES | "hostExport";
};

type Findings = {
  /** Permissions that differ from this release's list: missing, or more than it accepts. */
  permissions: string[];
  /** What no permission can fix: objects gone or changed since this release. */
  incompatible: string[];
};

/**
 * Throws unless this release's roles can work with the permissions a newer
 * database already has. Only reads.
 */
export async function assertRolesFitNewerDatabase(
  sql: postgres.Sql,
  schema: string,
  newer: readonly string[],
  roles: readonly ProvisionedRole[],
): Promise<void> {
  const permissions: string[] = [];
  const incompatible: string[] = [];
  for (const { role, needs } of roles) {
    const [row] = await sql<{ superuser: boolean }[]>`
      select rolsuper as superuser from pg_roles where rolname = ${role}`;
    // A new role holds what PUBLIC holds, as this built-in one does. Checking
    // it still tells whether this release fits the database at all.
    const subject = row ? role : "pg_signal_backend";
    // Superusers pass every permission check, so nothing else can be told yet.
    if (row?.superuser && needs !== "hostExport") {
      permissions.push(`${role}: is a superuser`);
      continue;
    }
    const findings =
      needs === "app"
        ? await inspectAppRole(sql, schema, subject)
        : needs === "hostExport"
          ? await inspectHostExportRole(sql, subject)
          : await inspectArtifactRole(sql, schema, subject, needs);
    // Named per role, so one role's findings can't crowd out another's.
    const describe = (list: readonly string[]) =>
      list.length === 0
        ? []
        : [
            named(
              [...new Set(list)].map((finding) => `${role}: ${finding}`),
              "; ",
            ),
          ];
    incompatible.push(...describe(findings.incompatible));
    permissions.push(...describe(row ? findings.permissions : ["the role does not exist"]));
  }
  const unchanged =
    "This run changed no role, password or permission. A migrate step before it may already have applied this release's own migrations.";
  if (incompatible.length > 0) {
    throw new Error(
      `${describeNewer(newer)} This release can't run on it, and no upgrade job can change that: ${incompatible.join("; ")}. Deploy the newest release. ${unchanged} ${LEFTOVER_NOTE}`,
    );
  }
  if (permissions.length > 0) {
    throw new Error(
      `${describeNewer(newer)} This release needs different permissions: ${permissions.join("; ")}. Run the upgrade job of the newest release with the same role settings, then retry. If the same permissions are still reported, this release can't run on this database: deploy the newest release. ${unchanged} ${LEFTOVER_NOTE}`,
    );
  }
}

async function inspectAppRole(sql: postgres.Sql, schema: string, role: string): Promise<Findings> {
  const options = { rlsStrategy: "force", expectedRole: role, targetSchema: schema } as const;
  const actual = await inspectRuntimeDatabasePosture(
    drizzle(sql, { schema: databaseSchema }),
    options,
    undefined,
    role,
  );
  // Provisioning has already refused unsafe memberships and is about to set
  // these attributes, so judge the role as it will be.
  const posture = {
    ...actual,
    memberships: [],
    identity: {
      ...actual.identity,
      currentUser: role,
      sessionUser: role,
      rowSecurity: "on",
      canLogin: true,
      superuser: false,
      inherit: false,
      createRole: false,
      createDatabase: false,
      replication: false,
      bypassRls: false,
    },
  };
  // What this release would still refuse with exactly its own permissions is
  // about the objects themselves.
  const incompatible = evaluateRuntimeDatabaseContract(
    withExactRuntimeGrants(posture, options),
    options,
  );
  const permissions = evaluateRuntimeDatabaseContract(posture, options).filter(
    (finding) => !incompatible.includes(finding),
  );
  const written = Object.entries(RUNTIME_TABLE_PRIVILEGES)
    .filter(([, privileges]) => privileges.includes("INSERT"))
    .map(([table]) => table);
  const sequences = await sql<{ name: string }[]>`
    select s.relname::text as name
    from pg_class s
    join pg_depend d on d.classid = 'pg_class'::regclass and d.objid = s.oid
      and d.refclassid = 'pg_class'::regclass and d.deptype = 'a'
    join pg_class t on t.oid = d.refobjid
    join pg_namespace n on n.oid = t.relnamespace
    where n.nspname = ${schema} and t.relname = any(${written}::text[])
      -- CASE, because PostgreSQL may otherwise test privileges first, which fails on an index.
      and case when s.relkind = 'S' then not has_sequence_privilege(${role}::name, s.oid, 'USAGE') else false end
    order by 1`;
  const queue = await inspectJobQueue(sql, orchestratorJobsSchema(schema), role);
  return {
    permissions: [
      ...permissions,
      ...(actual.permissionDrift?.missing ?? []),
      ...(actual.permissionDrift?.unread ?? [])
        .filter(({ kind }) => kind === "missing")
        .map(({ reason }) => `some permissions could not be checked: ${reason}`),
      ...sequences.map(({ name }) => `sequence ${name} lacks USAGE`),
      ...queue.permissions,
    ],
    incompatible: [...incompatible, ...queue.incompatible],
  };
}

async function inspectJobQueue(sql: postgres.Sql, schema: string, role: string): Promise<Findings> {
  const usage = await inspectSchemaUsage(sql, role, [schema]);
  if (usage.incompatible.length > 0) return usage;
  const { tables, routines } = JOB_QUEUE_OBJECTS;
  const found = await sql<{ name: string; present: boolean; missing: string[] }[]>`
    select wanted.name, c.oid is not null as present,
      array(select p from unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE']) p
        where c.oid is not null and not has_table_privilege(${role}::name, c.oid, p)) as missing
    from unnest(${[...tables.required, ...tables.optional]}::text[]) wanted(name)
    left join pg_class c on c.relname = wanted.name and c.relkind in ('r', 'p')
      and c.relnamespace = (select oid from pg_namespace where nspname = ${schema})
    order by wanted.name`;
  const [state] = await sql<{ present: boolean; usable: boolean }[]>`
    select count(*) > 0 as present,
      coalesce(bool_and(has_type_privilege(${role}::name, t.oid, 'USAGE')), false) as usable
    from pg_type t join pg_namespace n on n.oid = t.typnamespace
    where n.nspname = ${schema} and t.typname = 'job_state'`;
  const required = new Set<string>(tables.required);
  const core = await inspectRoutines(sql, role, schema, routines.required);
  const optional = await inspectRoutines(sql, role, schema, routines.optional);
  return {
    permissions: [
      ...usage.permissions,
      ...found
        .filter((table) => table.missing.length > 0)
        .map((table) => `table ${schema}.${table.name} lacks ${table.missing.join(", ")}`),
      ...(state?.present && !state.usable ? [`type ${schema}.job_state lacks USAGE`] : []),
      ...core.permissions,
      ...optional.permissions,
    ],
    incompatible: [
      ...found
        .filter((table) => !table.present && required.has(table.name))
        .map((table) => `table ${schema}.${table.name} does not exist`),
      ...(state?.present ? [] : [`type ${schema}.job_state does not exist`]),
      ...core.incompatible,
    ],
  };
}

async function inspectArtifactRole(
  sql: postgres.Sql,
  schema: string,
  role: string,
  capability: keyof typeof ARTIFACT_CAPABILITY_ROUTINES,
): Promise<Findings> {
  return combined([
    await inspectSchemaUsage(sql, role, [schema, "opengeni_private"]),
    await inspectRoutines(sql, role, "opengeni_private", ARTIFACT_CAPABILITY_ROUTINES[capability]),
  ]);
}

async function inspectHostExportRole(sql: postgres.Sql, role: string): Promise<Findings> {
  return combined([
    await inspectSchemaUsage(sql, role, ["opengeni_host_export"]),
    await inspectRoutines(sql, role, "opengeni_host_export", HOST_EXPORT_ROUTINES),
  ]);
}

function combined(parts: readonly Findings[]): Findings {
  return {
    permissions: parts.flatMap((part) => part.permissions),
    incompatible: parts.flatMap((part) => part.incompatible),
  };
}

/** CONNECT on the database and USAGE on each schema. */
async function inspectSchemaUsage(
  sql: postgres.Sql,
  role: string,
  schemas: readonly string[],
): Promise<Findings> {
  const [database] = await sql<{ connect: boolean }[]>`
    select has_database_privilege(${role}::name, current_database(), 'CONNECT') as connect`;
  const rows = await sql<{ name: string; present: boolean; usable: boolean | null }[]>`
    select wanted.name, n.oid is not null as present,
      has_schema_privilege(${role}::name, n.oid, 'USAGE') as usable
    from unnest(${[...schemas]}::text[]) wanted(name)
    left join pg_namespace n on n.nspname = wanted.name`;
  return {
    permissions: [
      ...(database?.connect ? [] : ["lacks CONNECT on the database"]),
      ...rows
        .filter((row) => row.present && !row.usable)
        .map((row) => `lacks USAGE on schema ${row.name}`),
    ],
    incompatible: rows
      .filter((row) => !row.present)
      .map((row) => `schema ${row.name} does not exist`),
  };
}

/** EXECUTE on each routine: a bare name covers every overload, a signature one. */
async function inspectRoutines(
  sql: postgres.Sql,
  role: string,
  schema: string,
  routines: readonly string[],
): Promise<Findings> {
  const rows = await sql<{ name: string; present: boolean; usable: boolean }[]>`
    select wanted.name, count(p.oid) > 0 as present,
      coalesce(bool_and(has_function_privilege(${role}::name, p.oid, 'EXECUTE')), false) as usable
    from unnest(${[...routines]}::text[]) wanted(name)
    left join pg_proc p
      on p.pronamespace = (select oid from pg_namespace where nspname = ${schema})
      and p.proname = split_part(wanted.name, '(', 1)
      and (wanted.name not like '%(%'
        or p.oid = to_regprocedure(quote_ident(${schema}) || '.' || wanted.name))
    group by wanted.name order by wanted.name`;
  return {
    permissions: rows
      .filter((row) => row.present && !row.usable)
      .map((row) => `lacks EXECUTE on ${schema}.${row.name}`),
    incompatible: rows
      .filter((row) => !row.present)
      .map((row) => `routine ${schema}.${row.name} does not exist`),
  };
}
