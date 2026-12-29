import { afterAll, afterEach, beforeAll, expect, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireBlankTestDatabase,
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { migrate } from "../src/migrate";
import { SQUASHED_MIGRATIONS } from "../src/migration-baseline";
import { UPGRADE_LOCK_KEY } from "../src/migration-upgrade-lock";
import { assertRolesFitNewerDatabase, readNewerMigrations } from "../src/newer-database";
import { orchestratorJobsSchema } from "../src/orchestrator-jobs";
import { provisionRoles } from "../src/provision-roles";

// A rollback, or an older chart installed again, runs an older release's role
// provisioning on a database a newer release has upgraded. This release plays
// the older one: the "newer" database lists a migration it doesn't know.
const realTest = test.skipIf(process.env.OPENGENI_REQUIRE_REAL_DB !== "1");
const NEWER = "9999_from_a_newer_release.sql";
const schema = "og_data";
const jobs = orchestratorJobsSchema(schema);
const suffix = crypto.randomUUID().slice(0, 8);
const appRole = `newer_app_${suffix}`;
const outboxRole = `newer_outbox_${suffix}`;
const materializerRole = `newer_materializer_${suffix}`;
const exportRole = `newer_export_${suffix}`;
const roles = [appRole, outboxRole, materializerRole, exportRole];

let database: RestrictedRuntimeTestDatabase | null = null;
const admin = () => database!.admin;

type Options = NonNullable<Parameters<typeof provisionRoles>[1]>;
const logins = (password: string): Options => ({
  appRole,
  appPassword: password,
  artifactOutboxDispatcherRole: outboxRole,
  artifactOutboxDispatcherPassword: password,
  artifactMaterializerRole: materializerRole,
  artifactMaterializerPassword: password,
  hostExportRole: exportRole,
  hostExportPassword: password,
  temporalPassword: "",
});

const provision = (password = "first", overrides: Options = {}) =>
  provisionRoles(database!.adminUrl, {
    targetSchema: schema,
    rlsStrategy: "force",
    ...logins(password),
    ...overrides,
  });

const failure = (run: Promise<unknown>): Promise<string> =>
  run.then(
    () => "succeeded",
    (error: unknown) => String(error),
  );

const markNewer = () => admin()`insert into schema_migrations (name) values (${NEWER})`;

/** The upgrade job of the newer release: it knows the migration. */
async function newestJob(password = "first"): Promise<void> {
  await admin()`delete from schema_migrations where name = ${NEWER}`;
  await provision(password);
  await markNewer();
}

/** Every explicit grant, default privilege and role membership in the database. */
async function permissions(): Promise<string[]> {
  const rows = await admin()<{ entry: string }[]>`
    select format('%s: %s%s on %s', coalesce(r.rolname, 'PUBLIC'), a.privilege_type,
      case when a.is_grantable then ' with grant option' else '' end, o.name) as entry
    from (
      select 'relation ' || oid::regclass::text as name, relacl as acl from pg_class
      union all
      select 'column ' || attrelid::regclass::text || '.' || attname, attacl from pg_attribute
      union all
      select 'routine ' || oid::regprocedure::text, coalesce(proacl, acldefault('f', proowner))
        from pg_proc
      union all
      select 'schema ' || nspname, nspacl from pg_namespace
      union all
      select 'type ' || oid::regtype::text, typacl from pg_type
      union all
      select 'database', datacl from pg_database where datname = current_database()
      union all
      select format('default %s in %s by %s', defaclobjtype, defaclnamespace::regnamespace,
        defaclrole::regrole), defaclacl from pg_default_acl
    ) o
    cross join lateral aclexplode(o.acl) a
    left join pg_roles r on r.oid = a.grantee
    union all
    select format('%s is a member of %s', member::regrole, roleid::regrole)
    from pg_auth_members
    where member::regrole::text = any(${roles}) or roleid::regrole::text = any(${roles})
    order by 1`;
  return rows.map((row) => row.entry);
}

const passwords = async (): Promise<unknown[]> => [
  ...(await admin()`
    select rolname, rolpassword, rolcanlogin, rolinherit from pg_authid
    where rolname = any(${roles}) order by 1`),
];

async function canLogIn(role: string, password: string): Promise<boolean> {
  const url = new URL(database!.adminUrl);
  url.username = role;
  url.password = password;
  const sql = postgres(url.toString(), { max: 1, connect_timeout: 10 });
  return await sql`select 1`
    .then(
      () => true,
      () => false,
    )
    .finally(() => sql.end({ timeout: 1 }));
}

const futureTable = (table: string) => `
  create table ${table} (id int);
  alter table ${table} enable row level security;
  alter table ${table} force row level security;
  create policy future on ${table} using (true);`;

/** What a newer release might add: objects this release has never heard of. */
const FUTURE = `
  ${futureTable(`${schema}.future_table`)}
  grant select, insert on ${schema}.future_table to ${appRole};
  create function opengeni_private.future_granted() returns int language sql as 'select 1';
  revoke all on function opengeni_private.future_granted() from public;
  grant execute on function opengeni_private.future_granted() to ${appRole}, ${outboxRole}, ${materializerRole};
  create function opengeni_private.future_withheld() returns int language sql as 'select 1';
  revoke all on function opengeni_private.future_withheld() from public;
  create table ${jobs}.future_withheld (id int);
  create function ${jobs}.future_withheld() returns int language sql as 'select 1';
  revoke all on function ${jobs}.future_withheld() from public;
  create function opengeni_host_export.future_withheld() returns int language sql as 'select 1';
  revoke all on function opengeni_host_export.future_withheld() from public, ${exportRole};
  alter default privileges in schema opengeni_private grant execute on functions to ${outboxRole};`;
const FUTURE_GONE = `
  alter default privileges in schema opengeni_private revoke execute on functions from ${outboxRole};
  drop table if exists ${schema}.future_table, ${jobs}.future_withheld;
  drop function if exists opengeni_private.future_granted(), opengeni_private.future_withheld(),
    ${jobs}.future_withheld(), opengeni_host_export.future_withheld();`;
const future = (entries: string[]) => entries.filter((entry) => entry.includes("future_"));

let warnings: ReturnType<typeof spyOn>;
const warned = () => warnings.mock.calls.map((call: unknown[]) => String(call[0])).join("\n");

beforeAll(async () => {
  if (process.env.OPENGENI_REQUIRE_REAL_DB !== "1") return;
  database = await acquireRestrictedRuntimeTestDatabase("newer-database", schema);
  if (!database) throw new Error("Real PostgreSQL required");
  warnings = spyOn(console, "warn");
  await provision();
}, 600_000);

afterEach(async () => {
  if (!database) return;
  await admin()`delete from schema_migrations where name = ${NEWER}`;
  await admin().unsafe(FUTURE_GONE);
  await provision();
  warnings.mockClear();
});

afterAll(async () => {
  if (!database) return;
  warnings.mockRestore();
  for (const role of roles) await admin().unsafe(`drop owned by ${role}; drop role ${role}`);
  await database.release();
}, 120_000);

realTest("on a newer database, roles get logins and every permission stays", async () => {
  await admin().unsafe(FUTURE);
  await markNewer();
  const before = await permissions();
  expect(future(before).length).toBeGreaterThan(4);
  expect(before).toContain(`${appRole}: SELECT on relation future_table`);
  const result = await provision("second");
  expect(await permissions()).toEqual(before);
  expect(result).toMatchObject({ appRole, artifactOutboxDispatcherRole: outboxRole });
  expect(warned()).toContain(
    `A newer Opengeni release has upgraded this database: it has 1 migration this release doesn't know (${NEWER}). Existing Opengeni permissions were kept and none were added or removed. To bring them up to date, run the upgrade job of the newest release.`,
  );
  for (const role of roles) expect(await canLogIn(role, "second")).toBe(true);
  // Running the same job again is the same.
  await provision("second");
  expect(await permissions()).toEqual(before);
});

realTest("on a database that isn't newer, permissions converge as before", async () => {
  const clean = await permissions();
  await admin().unsafe(FUTURE);
  await admin().unsafe(`grant delete on ${schema}.schema_migrations to ${appRole}`);
  await provision();
  const after = await permissions();
  expect(after).not.toContain(`${appRole}: SELECT on relation future_table`);
  expect(after).not.toContain(`${appRole}: DELETE on relation schema_migrations`);
  expect(after).not.toContain(
    `${outboxRole}: EXECUTE on routine opengeni_private.future_granted()`,
  );
  await admin().unsafe(FUTURE_GONE);
  expect(await permissions()).toEqual(clean);
  expect(warned()).toBe("");
});

realTest("a missing permission stops the run before it changes anything", async () => {
  await admin().unsafe(`
    revoke insert on ${schema}.sessions from ${appRole};
    revoke all on ${jobs}.job from ${appRole};
    revoke execute on function opengeni_private.release_editable_artifact_live_outbox(text,text,integer,name)
      from ${outboxRole};
    revoke execute on function opengeni_private.fail_editable_artifact_materialization(uuid,uuid,text,text,text,integer,text,name)
      from ${materializerRole};
    revoke all on sequence ${schema}.auth_runs_health_sequence_seq from ${appRole};
    revoke all on sequence ${schema}.site_host_generation_seq from ${appRole};
    revoke execute on all functions in schema opengeni_host_export from ${exportRole};`);
  await markNewer();
  const before = [await permissions(), await passwords()];
  const error = await failure(provision("second"));
  expect(error).toContain("This release needs different permissions:");
  expect(error).toMatch(new RegExp(`${appRole}: table sessions lacks [^;]*INSERT`));
  expect(error).toContain(`${appRole}: table ${jobs}.job lacks SELECT, INSERT, UPDATE, DELETE`);
  expect(error).toContain(`${outboxRole}: lacks EXECUTE on opengeni_private.release_editable`);
  expect(error).toContain(`${materializerRole}: lacks EXECUTE on opengeni_private.fail_editable`);
  expect(error).toContain(`${appRole}: sequence auth_runs_health_sequence_seq lacks USAGE`);
  expect(error).toContain(
    `${appRole}: runtime role lacks USAGE on sequence site_host_generation_seq`,
  );
  expect(error).toContain(`${exportRole}: lacks EXECUTE on opengeni_host_export.`);
  expect(error).toContain("Run the upgrade job of the newest release");
  expect(error).toContain("This run changed no role, password or permission.");
  expect(error).not.toContain("second");
  expect([await permissions(), await passwords()]).toEqual(before);
  await newestJob();
  await provision("second");
  expect(await canLogIn(appRole, "second")).toBe(true);
});

realTest("extra permissions are left to the newest release's job", async () => {
  // What a job shipped before this check can leave behind on a newer database.
  await admin().unsafe(`${FUTURE}
    create function opengeni_private.future_definer() returns int
      language sql security definer set search_path = pg_catalog as 'select 1';
    revoke all on function opengeni_private.future_definer() from public;
    grant execute on function opengeni_private.future_definer() to ${appRole};
    grant truncate on ${schema}.sessions to ${appRole};`);
  await markNewer();
  try {
    const before = [await permissions(), await passwords()];
    const error = await failure(provision("second"));
    expect(error).toContain("This release needs different permissions:");
    expect(error).toContain("future_definer");
    expect(error).toMatch(/table sessions [^;]*TRUNCATE/);
    expect(error).toContain("Run the upgrade job of the newest release");
    expect(error).not.toContain("no upgrade job can change that");
    expect([await permissions(), await passwords()]).toEqual(before);
    await admin()`delete from schema_migrations where name = ${NEWER}`;
    // This release can't play the newest one with a function it doesn't know.
    await admin().unsafe("drop function opengeni_private.future_definer()");
    await newestJob();
    await provision("second");
    expect(await canLogIn(appRole, "second")).toBe(true);
  } finally {
    await admin().unsafe("drop function if exists opengeni_private.future_definer()");
  }
});

realTest("an unsafe role membership is refused before anything else is checked", async () => {
  await admin().unsafe(`
    revoke insert on ${schema}.sessions from ${appRole};
    grant pg_read_all_data to ${appRole};`);
  await markNewer();
  try {
    const before = [await permissions(), await passwords()];
    expect(await failure(provision("second"))).toContain(
      "remove privilege-bearing role relationships first",
    );
    expect([await permissions(), await passwords()]).toEqual(before);
  } finally {
    await admin().unsafe(`revoke pg_read_all_data from ${appRole}`);
  }
});

realTest("a role that is a superuser is refused until the newest job runs", async () => {
  await markNewer();
  for (const role of [appRole, outboxRole]) {
    await admin().unsafe(`alter role ${role} superuser`);
    try {
      const error = await failure(provision("second"));
      expect(error).toContain(`This release needs different permissions: ${role}: is a superuser.`);
    } finally {
      await newestJob();
    }
    await provision("first");
  }
});

realTest("an object the newer release removed is not blamed on a missing permission", async () => {
  await admin().unsafe(`
    alter function opengeni_private.release_editable_artifact_live_outbox(text,text,integer,name)
      rename to future_release;
    alter table ${schema}.sessions rename to future_sessions;`);
  await markNewer();
  try {
    const before = [await permissions(), await passwords()];
    const error = await failure(provision("second"));
    expect(error).toContain("This release can't run on it, and no upgrade job can change that:");
    expect(error).toContain("sessions");
    expect(error).toContain(
      `${outboxRole}: routine opengeni_private.release_editable_artifact_live_outbox(text,text,integer,name) does not exist`,
    );
    expect(error).not.toContain("Run the upgrade job of the newest release");
    expect([await permissions(), await passwords()]).toEqual(before);
  } finally {
    await admin().unsafe(`
      alter function opengeni_private.future_release(text,text,integer,name)
        rename to release_editable_artifact_live_outbox;
      alter table ${schema}.future_sessions rename to sessions;`);
  }
});

realTest("a new login role waits for the newest release's job", async () => {
  const added = `newer_added_${suffix}`;
  const run = () => provision("first", { appRole: added });
  const exists = async () =>
    (await admin()`select 1 from pg_roles where rolname = ${added}`).length > 0;
  await markNewer();
  const error = await failure(run());
  expect(error).toContain(`different permissions: ${added}: the role does not exist.`);
  expect(await exists()).toBe(false);
  await admin()`delete from schema_migrations where name = ${NEWER}`;
  try {
    await run();
    await markNewer();
    await run();
    expect(await canLogIn(added, "first")).toBe(true);
  } finally {
    await admin().unsafe(`drop owned by ${added}; drop role ${added}`);
  }
});

realTest("a table added by a migration of an older release keeps its grant", async () => {
  // A hotfix of an older release line: its own table on a newer database.
  const directory = await mkdtemp(join(tmpdir(), "opengeni-hotfix-"));
  await markNewer();
  try {
    await writeFile(
      join(directory, "9998_hotfix_table.sql"),
      `${futureTable("future_table")}
       do $$ declare app_role text; begin
         for app_role in select jsonb_array_elements_text(coalesce(
           nullif(current_setting('opengeni.migration_application_roles', true), ''), '[]')::jsonb)
         loop execute format('grant select on future_table to %I', app_role); end loop;
       end $$;`,
    );
    await migrate(database!.ownerUrl, schema, {
      migrationsDirectory: directory,
      applicationDatabaseRoles: [appRole],
    });
    await provision();
    expect(await permissions()).toContain(`${appRole}: SELECT on relation future_table`);
  } finally {
    await rm(directory, { recursive: true });
    await admin()`delete from schema_migrations where name = '9998_hotfix_table.sql'`;
  }
});

realTest("a newer release that upgrades while this run waits is noticed", async () => {
  await admin().unsafe(FUTURE);
  const before = await permissions();
  const newer = await admin().reserve();
  let run: Promise<unknown>;
  try {
    await newer`select pg_advisory_lock(${UPGRADE_LOCK_KEY})`;
    run = provision();
    while (!warned().includes("Waiting for another upgrade")) await Bun.sleep(20);
    await newer`insert into ${newer(schema)}.schema_migrations (name) values (${NEWER})`;
  } finally {
    await newer`select pg_advisory_unlock(${UPGRADE_LOCK_KEY})`;
    newer.release();
  }
  await run;
  expect(warned()).toContain("Existing Opengeni permissions were kept");
  expect(await permissions()).toEqual(before);
});

realTest("a run that loses its connection, and so the lock, stops", async () => {
  // Hold the run at its Temporal step, which uses a second connection, while
  // the first one is idle. Reconnecting there would go on without the lock.
  const temporalRole = `newer_temporal_${suffix}`;
  const [{ name }] = (await admin()`select current_database() as name`) as unknown as [
    { name: string },
  ];
  const run = () =>
    provision("second", {
      temporalRole,
      temporalPassword: "temporal",
      temporalDatabases: [name],
    });
  const [{ owner }] = (await admin()`
    select nspowner::regrole::text as owner from pg_namespace where nspname = 'public'`) as unknown as [
    { owner: string },
  ];
  await admin().unsafe(FUTURE);
  try {
    const ofApp = async () =>
      future(await permissions()).filter((entry) => entry.startsWith(`${appRole}: `));
    const before = await ofApp();
    expect(before.length).toBeGreaterThan(1);
    const blocker = await admin().reserve();
    let stopped: Promise<string>;
    try {
      await blocker.unsafe(`begin; grant usage on schema public to ${owner}`);
      stopped = failure(run());
      const waiting = () => admin()`
        select 1 from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
          and query like 'GRANT USAGE, CREATE ON SCHEMA public%'`;
      while ((await waiting()).length === 0) await Bun.sleep(20);
      await admin()`
        select pg_terminate_backend(pid) from pg_locks
        where locktype = 'advisory' and granted and objid = ${UPGRADE_LOCK_KEY}
          and database = (select oid from pg_database where datname = current_database())`;
      await Bun.sleep(200);
    } finally {
      await blocker.unsafe("rollback");
      blocker.release();
    }
    expect(await stopped).toContain("CONNECTION_");
    // The app role's permissions come after that step.
    expect(await ofApp()).toEqual(before);
    await run();
    expect(await ofApp()).not.toEqual(before);
    expect(await canLogIn(appRole, "second")).toBe(true);
  } finally {
    await admin().unsafe(`
      drop owned by ${temporalRole};
      drop role ${temporalRole};`);
  }
});

realTest("the check reports exactly the permissions provisioning grants", async () => {
  const wanted = [
    { role: appRole, needs: "app" },
    { role: outboxRole, needs: "outbox" },
    { role: materializerRole, needs: "materializer" },
    { role: exportRole, needs: "hostExport" },
  ] as const;
  // Everything present: nothing to report. Everything gone: only permissions
  // to report, so no object is mistaken for one a newer release removed.
  await assertRolesFitNewerDatabase(admin(), schema, [NEWER], wanted);
  for (const role of roles) await admin().unsafe(`drop owned by ${role}`);
  const [name] = await admin()<{ name: string }[]>`select current_database() as name`;
  await admin().unsafe(`revoke connect on database "${name!.name}" from public`);
  for (const each of wanted) {
    const error = await failure(assertRolesFitNewerDatabase(admin(), schema, [NEWER], [each]));
    expect(error).toContain("This release needs different permissions:");
  }
  await admin().unsafe(`grant connect on database "${name!.name}" to public`);
});

realTest("a permission that can't be checked stops the run", async () => {
  // Superusers may call every function, so this check runs as the owner.
  const owner = postgres(database!.ownerUrl, { max: 1 });
  const app = [{ role: appRole, needs: "app" }] as const;
  const format = `function pg_catalog.format(text, variadic "any")`;
  try {
    await assertRolesFitNewerDatabase(owner, schema, [NEWER], app);
    await admin().unsafe(`revoke execute on ${format} from public`);
    const error = await failure(assertRolesFitNewerDatabase(owner, schema, [NEWER], app));
    expect(error).toContain("This release needs different permissions:");
    expect(error).toContain("some permissions could not be checked: 42501 permission denied");
  } finally {
    await admin().unsafe(`grant execute on ${format} to public`);
    await owner.end({ timeout: 1 });
  }
});

realTest("names folded into the baseline or retired are not newer", async () => {
  expect((await readNewerMigrations(admin(), schema)).newer).toEqual([]);
  const old = [
    ...SQUASHED_MIGRATIONS,
    "0078_quarantine_credential_bearing_catalog_urls.sql",
    "0141_slack_bot_delete_idempotency.sql",
    "0315_human_confirmed_activation_resumed_generation.sql",
    "0659_session_archive_preference_snapshot_export.sql",
  ];
  expect(old.length).toBeGreaterThan(100);
  const undo = new Error("undo");
  await admin()
    .begin(async (sql) => {
      await sql`insert into schema_migrations (name)
        select unnest(${old}::text[]) on conflict do nothing`;
      expect((await readNewerMigrations(sql as unknown as postgres.Sql, schema)).newer).toEqual([]);
      throw undo;
    })
    .catch((error) => {
      if (error !== undo) throw error;
    });
});

realTest("an installed database whose migration list can't be read is refused", async () => {
  const before = [await permissions(), await passwords()];
  const missing = await failure(provision("second", { targetSchema: "other_schema" }));
  expect(missing).toContain('schema "other_schema" has no schema_migrations table');
  expect(missing).toContain("No role, password or permission was changed.");
  await admin()`alter table schema_migrations rename column name to renamed`;
  try {
    expect(await failure(provision("second"))).toContain("could not be read");
  } finally {
    await admin()`alter table schema_migrations rename column renamed to name`;
  }
  await admin()`create table emptied as select * from schema_migrations`;
  await admin()`delete from schema_migrations`;
  try {
    expect(await failure(provision("second"))).toContain("that lists its migrations");
  } finally {
    await admin()`insert into schema_migrations select * from emptied`;
    await admin()`drop table emptied`;
  }
  expect([await permissions(), await passwords()]).toEqual(before);
});

realTest("a scoped host that names no schema is recognized as newer too", async () => {
  // The tables are in og_data, which the host doesn't say.
  const scoped = (overrides: Options = {}) =>
    provisionRoles(database!.adminUrl, {
      rlsStrategy: "scoped",
      ...logins("second"),
      ...overrides,
    });
  const withoutRoles = {
    artifactOutboxDispatcherPassword: "",
    artifactMaterializerPassword: "",
    hostExportPassword: "",
  };
  await admin().unsafe(FUTURE);
  const forPublic = "function opengeni_private.maintenance_claim_active(text,text)";
  await admin().unsafe(`grant execute on ${forPublic} to public`);
  // Another application's list counts for nothing, even with the same owner.
  // Neither does another role's, even if it names one of Opengeni's migrations.
  const [{ owner }] = (await admin()`
    select nspowner::regrole::text as owner from pg_namespace where nspname = 'opengeni_private'`) as unknown as [
    { owner: string },
  ];
  await admin().unsafe(`
    create schema future_other;
    create table future_other.schema_migrations (name text);
    insert into future_other.schema_migrations values ('from_another_application');
    alter table future_other.schema_migrations owner to ${owner};
    create schema future_planted;
    create table future_planted.schema_migrations (name text);
    insert into future_planted.schema_migrations values ('planted'), ('${SQUASHED_MIGRATIONS[0]}');
    alter table future_planted.schema_migrations owner to ${appRole};`);
  try {
    const before = await permissions();
    await markNewer();
    // Main grants these roles USAGE on "public" when no schema is named.
    await scoped();
    expect(await permissions()).toEqual(before);
    expect(warned()).toContain(NEWER);
    expect(warned()).not.toContain("from_another_application");
    expect(warned()).not.toContain("planted");
    // The roles are checked where the tables are, not in "public".
    await admin().unsafe(`revoke usage on schema ${schema} from ${outboxRole}`);
    expect(await failure(scoped())).toContain(`${outboxRole}: lacks USAGE on schema ${schema}.`);
    await admin().unsafe(`grant usage on schema ${schema} to ${outboxRole}`);
    expect(await permissions()).toEqual(before);

    await admin()`alter table schema_migrations rename to hidden_migrations`;
    try {
      const unchanged = [await permissions(), await passwords()];
      expect(await failure(scoped())).toContain("Pass targetSchema");
      warnings.mockClear();
      await scoped(withoutRoles);
      expect(warned()).toContain("so no Opengeni permission was changed");
      expect([await permissions(), await passwords()]).toEqual(unchanged);
    } finally {
      await admin()`alter table hidden_migrations rename to schema_migrations`;
    }
    await admin()`delete from schema_migrations where name = ${NEWER}`;
    warnings.mockClear();
    await scoped();
    expect(warned()).toBe("");
    expect(await permissions()).not.toContain(
      `${outboxRole}: EXECUTE on routine opengeni_private.future_granted()`,
    );
  } finally {
    await admin().unsafe("drop schema future_other, future_planted cascade");
  }
});

realTest("provisioning before the first migration still works", async () => {
  const blank = await acquireBlankTestDatabase("newer-database-blank");
  if (!blank) throw new Error("Real PostgreSQL required");
  try {
    await provisionRoles(blank.databaseUrl, {
      rlsStrategy: "force",
      appRole,
      appPassword: "first",
      temporalPassword: "",
    });
    // A scoped host that doesn't name its schema has no app role to grant to.
    const scoped = await provisionRoles(database!.adminUrl, {
      rlsStrategy: "scoped",
      temporalPassword: "",
    });
    expect(scoped.appRole).toBeNull();
    expect(warned()).toBe("");
  } finally {
    const sql = postgres(blank.databaseUrl, { max: 1 });
    await sql.unsafe(`drop owned by ${appRole}`);
    await sql.end();
    await blank.release();
  }
});
