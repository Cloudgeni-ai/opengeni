import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb } from "../src/database";
import { provisionRoles } from "../src/provision-roles";
import { classifyRuntimeDatabasePosture } from "../src/runtime-posture/readiness";
import { evaluateRuntimeDatabasePosture } from "../src/runtime-posture/contract";
import { inspectRuntimeDatabasePosture } from "../src/runtime-posture/inspection";
import { OWNER_TRIGGER_GUARD_PREFIX as GUARD_PREFIX } from "../src/runtime-posture/maintenance-probes";
import { RUNTIME_EXECUTABLE_OWNER_DEFINERS } from "./fixtures/runtime-executable-owner-routines";

// CREATE TRIGGER needs EXECUTE on the trigger function, and a role can attach
// a trigger to any table it owns, such as its own temporary table. Firing a
// trigger needs no EXECUTE at all. So a runtime role holding EXECUTE on an
// owner SECURITY DEFINER trigger function could run it as the owner, over a
// table, schema and rows it chose (1968_runtime_role_owner_trigger_execute,
// 1989_runtime_role_owner_trigger_execute_rest). The guard: the runtime role
// and PUBLIC execute only the reviewed owner definers in
// fixtures/runtime-executable-owner-routines.ts and no owner trigger function,
// and every owner definer trigger function refuses a table whose owner lacks
// its rights (a temporary table, or one the runtime role created) even when a
// grant is restored. Checked on a dedicated data schema and on a standalone
// `public` install, after role provisioning (which grants the runtime role
// every private function but these).

const realTest = test.skipIf(process.env.OPENGENI_REQUIRE_REAL_DB !== "1");
const MIGRATION = readFileSync(
  resolve(import.meta.dir, "../drizzle/1968_runtime_role_owner_trigger_execute.sql"),
  "utf8",
);
const REST_MIGRATION = readFileSync(
  resolve(import.meta.dir, "../drizzle/1989_runtime_role_owner_trigger_execute_rest.sql"),
  "utf8",
);
const SEED = "opengeni_private.ensure_workspace_session_activity_revision(text,uuid,uuid)";
const sorted = (values: readonly string[]) => [...values].sort();

test("1968 wraps with exactly the guard role provisioning and this test look for", () => {
  // The migration's `guard` literal: E'…' plus continuation lines, one per line.
  const literal = MIGRATION.split("guard constant text :=")[1]!.split(";\n")[0]!;
  const decoded = [...literal.matchAll(/'((?:[^']|'')*)'/g)]
    .map((match) => match[1]!)
    .join("")
    .replaceAll("''", "'")
    .replaceAll("\\n", "\n");
  expect(decoded).toBe(GUARD_PREFIX);
});

for (const schema of ["og_data", "public"]) {
  describe(`${schema} install`, () => {
    let database: RestrictedRuntimeTestDatabase | null = null;
    let app: postgres.Sql | null = null;
    let owner: postgres.Sql | null = null;
    let runtimeRole = "";

    beforeAll(async () => {
      if (process.env.OPENGENI_REQUIRE_REAL_DB !== "1") return;
      database = await acquireRestrictedRuntimeTestDatabase(`trigger-execute-${schema}`, schema);
      if (!database) throw new Error("Real PostgreSQL is required");
      // One connection, so the temporary objects belong to the session that writes.
      app = postgres(database.appUrl, {
        max: 1,
        onnotice: () => {},
        connection: { search_path: schema },
      });
      owner = postgres(database.ownerUrl, {
        max: 1,
        onnotice: () => {},
        connection: { search_path: schema },
      });
      runtimeRole = (await app`select current_user::text as name`)[0]!.name;
    }, 180_000);

    afterAll(async () => {
      await app?.end();
      await owner?.end();
      await database?.release();
    }, 180_000);

    // Owner routines in every non-system schema, with the guard's signature form.
    async function ownerRoutines() {
      return database!.admin<
        {
          oid: number;
          signature: string;
          source: string;
          definer: boolean;
          trigger: boolean;
          runtime: boolean;
          public: boolean;
        }[]
      >`
        select p.oid::int as oid,
          format('%s.%s(%s)',
            case n.nspname when ${schema} then '<data>' else n.nspname end, p.proname,
            array_to_string(array(select format_type(t, null) from unnest(p.proargtypes) t), ','))
            as signature,
          p.prosrc as source,
          p.prosecdef as definer,
          p.prorettype in ('trigger'::regtype, 'event_trigger'::regtype) as trigger,
          has_function_privilege(${runtimeRole}, p.oid, 'EXECUTE') as runtime,
          exists(select from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) acl
            where acl.grantee = 0 and acl.privilege_type = 'EXECUTE') as public
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where p.proowner = (select relowner from pg_class where oid = ${`${schema}.sessions`}::regclass)
          and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_'
          and not exists (select from pg_depend d where d.classid = 'pg_proc'::regclass
            and d.objid = p.oid and d.deptype = 'e')
        order by 2`;
    }

    // Runs `body` as the runtime role in a transaction it always rolls back,
    // and returns the error it raised.
    async function asRuntime(body: (sql: postgres.TransactionSql) => Promise<unknown>) {
      let raised: postgres.PostgresError | null = null;
      await app!
        .begin(async (sql) => {
          try {
            await body(sql);
          } catch (error) {
            raised = error as postgres.PostgresError;
          }
          throw new Error("rollback");
        })
        .catch((error: Error) => {
          if (error.message !== "rollback") throw error;
        });
      return raised as postgres.PostgresError | null;
    }

    // Grants `grantee` EXECUTE on the routines while `body` runs, as a restored
    // grant would, and revokes it again afterwards.
    async function withExecute<T>(
      oids: readonly number[],
      grantee: string,
      body: () => Promise<T>,
    ): Promise<T> {
      const names = (
        await database!.admin<{ name: string }[]>`
          select oid::regprocedure::text as name from pg_proc where oid = any(${oids as number[]}::oid[])`
      ).map((row) => row.name);
      expect(names).toHaveLength(oids.length);
      const statements = (verb: "grant" | "revoke") =>
        names
          .map(
            (name) =>
              `${verb} execute on function ${name} ${verb === "grant" ? "to" : "from"} ${grantee}`,
          )
          .join(";\n");
      await database!.admin.unsafe(statements("grant"));
      try {
        return await body();
      } finally {
        await database!.admin.unsafe(statements("revoke"));
      }
    }

    realTest(
      "an owner trigger on the runtime role's own temporary table never runs as the owner",
      async () => {
        // The editable artifact projection check is SECURITY DEFINER and looks
        // its tables up in the triggering table's schema. On a temporary table
        // that is the caller's temporary schema, where a view can run any function.
        const probe = (sql: postgres.TransactionSql) =>
          sql.unsafe(`
          create function pg_temp.reveal() returns boolean language plpgsql as $$
          begin raise exception 'ran as %', current_user; end $$;
          create temp view editable_artifact_sequence_checkpoints as
            select 'a'::text as account_id, 'w'::text as workspace_id, 'i'::text as artifact_id,
              0::bigint as head_sequence, 'document'::text as modality, 'h'::text as state_hash,
              null::jsonb as causal_frontier, 'n'::text as native_revision
            where pg_temp.reveal();
          grant select on editable_artifact_sequence_checkpoints to public;
          create temp table editable_artifacts (account_id text, workspace_id text, id text,
            head_sequence bigint, modality text, state_hash text, causal_frontier jsonb,
            current_snapshot_id text);
          create trigger probe before insert on editable_artifacts for each row
            execute function opengeni_private.validate_editable_artifact_projection();
          insert into editable_artifacts values ('a', 'w', 'i', 0, 'document', 'h', null, 's');
        `);
        const denied = await asRuntime(probe);
        expect(`${denied?.code} ${denied?.message}`).toBe(
          "42501 permission denied for function opengeni_private.validate_editable_artifact_projection",
        );
        // A restored grant lends no owner rights either.
        const [routine] = await database!.admin<{ oid: number }[]>`
          select 'opengeni_private.validate_editable_artifact_projection()'::regprocedure::oid::int as oid`;
        const raised = await withExecute([routine!.oid], `"${runtimeRole}"`, () =>
          asRuntime(probe),
        );
        expect(raised?.message).not.toMatch(/ran as/);
        expect(`${raised?.code} ${raised?.message}`).toBe(
          "42501 trigger probe runs only on tables whose owner holds its function's rights",
        );
      },
    );

    realTest(
      "the runtime role executes no owner trigger function, and a restored grant lends no owner rights",
      async () => {
        const routines = await ownerRoutines();
        const triggers = routines.filter((routine) => routine.trigger);
        expect(triggers.length).toBeGreaterThan(200);
        expect(
          triggers.filter((routine) => routine.public).map((routine) => routine.signature),
        ).toEqual([]);
        expect(
          triggers.filter((routine) => routine.runtime).map((routine) => routine.signature),
        ).toEqual([]);
        // With the grant restored, each definer refuses a table whose owner
        // lacks its rights, before anything in its body runs.
        // (CREATE TRIGGER needs USAGE on the function's schema too.)
        const usable = new Set(
          (
            await database!.admin<{ oid: number }[]>`
              select p.oid::int as oid from pg_proc p
              where has_schema_privilege(${runtimeRole}, p.pronamespace, 'USAGE')`
          ).map((row) => row.oid),
        );
        const definers = triggers.filter((routine) => routine.definer && usable.has(routine.oid));
        expect(definers.length).toBeGreaterThan(100);
        const refused: Record<string, string | undefined> = {};
        await withExecute(
          definers.map((routine) => routine.oid),
          `"${runtimeRole}"`,
          async () => {
            for (const routine of definers) {
              const raised = await asRuntime(async (sql) => {
                const name = (
                  await sql<{ name: string }[]>`
            select ${routine.oid}::oid::regprocedure::text as name`
                )[0]!.name;
                await sql.unsafe(`create temp table probe (id integer)`);
                await sql.unsafe(
                  `create trigger probe before insert on probe for each row execute function ${name}`,
                );
                await sql.unsafe(`insert into probe values (1)`);
              });
              refused[routine.signature] = `${raised?.code} ${raised?.message}`;
            }
          },
        );
        expect(refused).toEqual(
          Object.fromEntries(
            definers.map((routine) => [
              routine.signature,
              "42501 trigger probe runs only on tables whose owner holds its function's rights",
            ]),
          ),
        );
        // And every owner definer trigger function checks first.
        expect(
          triggers
            .filter((routine) => routine.definer && !routine.source.startsWith(GUARD_PREFIX))
            .map((routine) => routine.signature),
        ).toEqual([]);
      },
      120_000,
    );

    realTest(
      "an owner definer trigger refuses a permanent table the runtime role owns",
      async () => {
        // A database where the runtime role may create in some schema (PUBLIC
        // CREATE on public, say) lets it own permanent tables too.
        const probeSchema = `trigger_execute_probe_${schema}`;
        await database!.admin.unsafe(
          `create schema ${probeSchema}; grant usage, create on schema ${probeSchema} to "${runtimeRole}"`,
        );
        try {
          const [routine] = (await ownerRoutines()).filter(
            (candidate) =>
              candidate.trigger &&
              candidate.definer &&
              candidate.signature.startsWith("opengeni_private."),
          );
          expect(routine).toBeDefined();
          const raised = await withExecute([routine!.oid], `"${runtimeRole}"`, () =>
            asRuntime(async (sql) => {
              const name = (
                await sql<{ name: string }[]>`
            select ${routine!.oid}::oid::regprocedure::text as name`
              )[0]!.name;
              await sql.unsafe(`create table ${probeSchema}.probe (id integer)`);
              await sql.unsafe(
                `create trigger probe before insert on ${probeSchema}.probe for each row execute function ${name}`,
              );
              await sql.unsafe(`insert into ${probeSchema}.probe values (1)`);
            }),
          );
          expect(`${raised?.code} ${raised?.message}`).toBe(
            "42501 trigger probe runs only on tables whose owner holds its function's rights",
          );
        } finally {
          await database!.admin.unsafe(`drop schema ${probeSchema} cascade`);
        }
      },
    );

    realTest(
      "the activity revision seed is owner-only, and writes only to a data schema the owner owns",
      async () => {
        const probe = (sql: postgres.TransactionSql) =>
          sql.unsafe(`
          create temp table workspace_session_activity_revisions (
            workspace_id uuid primary key, account_id uuid, revision bigint);
          grant all on workspace_session_activity_revisions to public;
          create function pg_temp.reveal() returns trigger language plpgsql as $$
          begin raise exception 'ran as %', current_user; end $$;
          create trigger probe before insert on workspace_session_activity_revisions
            for each row execute function pg_temp.reveal();
          select opengeni_private.ensure_workspace_session_activity_revision(
            pg_my_temp_schema()::regnamespace::text, gen_random_uuid(), gen_random_uuid());
        `);
        const denied = await asRuntime(probe);
        expect(`${denied?.code} ${denied?.message}`).toBe(
          "42501 permission denied for function ensure_workspace_session_activity_revision",
        );
        // A restored grant still reaches no schema but a data schema.
        const [seed] = await database!.admin<{ oid: number }[]>`
          select ${SEED}::regprocedure::oid::int as oid`;
        const raised = await withExecute([seed!.oid], `"${runtimeRole}"`, () => asRuntime(probe));
        expect(raised?.message).not.toMatch(/ran as/);
        expect(`${raised?.code} ${raised?.message}`).toBe(
          "42501 workspace session activity revisions live in a data schema",
        );
      },
    );

    realTest("the runtime role and PUBLIC execute only the reviewed owner definers", async () => {
      const routines = await ownerRoutines();
      const definers = routines.filter((routine) => routine.definer && !routine.trigger);
      // A new definer the runtime role must call: list it with its caller.
      // One only the owner or another definer calls: revoke EXECUTE from
      // PUBLIC and the runtime role in the migration that creates it.
      expect(
        sorted(
          definers
            .filter((routine) => routine.runtime || routine.public)
            .map((routine) => routine.signature),
        ),
      ).toEqual(sorted(RUNTIME_EXECUTABLE_OWNER_DEFINERS));
    });

    realTest("a trigger fires for a writer without EXECUTE on its function", async () => {
      // PostgreSQL checks EXECUTE on a trigger function only in CREATE TRIGGER.
      const fired = await database!.admin
        .begin(async (sql) => {
          await sql.unsafe(`
            create table trigger_execute_probe (id integer, stamped text);
            create function trigger_execute_probe_stamp() returns trigger
              language plpgsql security definer set search_path = pg_catalog, pg_temp
              as $$ begin new.stamped := current_user; return new; end $$;
            revoke execute on function trigger_execute_probe_stamp() from public;
            create trigger stamp before insert on trigger_execute_probe for each row
              execute function trigger_execute_probe_stamp();
          `);
          await sql.unsafe(`grant insert, select on trigger_execute_probe to "${runtimeRole}"`);
          await sql.unsafe(`set local role "${runtimeRole}"`);
          const allowed = (
            await sql<{ allowed: boolean }[]>`
            select has_function_privilege('trigger_execute_probe_stamp()', 'EXECUTE') as allowed`
          )[0]!.allowed;
          expect(allowed).toBe(false);
          await sql`insert into trigger_execute_probe (id) values (1)`;
          const [row] = await sql<{ stamped: string }[]>`select stamped from trigger_execute_probe`;
          throw Object.assign(new Error("rollback"), { stamped: row?.stamped });
        })
        .catch((error: Error & { stamped?: string }) => {
          if (error.message !== "rollback") throw error;
          return error.stamped;
        });
      expect(fired).toBe((await database!.admin`select current_user::text as name`)[0]!.name);
    });

    realTest(
      "strict readiness rejects runtime or PUBLIC EXECUTE on an owner trigger function, and running processes report it as degraded",
      async () => {
        const options = { rlsStrategy: "force" as const, targetSchema: schema };
        const client = createDb(database!.appUrl, { searchPath: schema, max: 1 });
        const inspect = async () => inspectRuntimeDatabasePosture(client.db, options);
        try {
          expect(evaluateRuntimeDatabasePosture(await inspect(), options)).toEqual([]);
          const triggers = (await ownerRoutines()).filter((routine) => routine.trigger);
          // One that no named check covers.
          const privateTrigger = triggers.find(
            (routine) =>
              routine.signature === "opengeni_private.advance_session_execution_context()",
          )!;
          const dataTrigger = triggers.find((routine) => routine.signature.startsWith("<data>."))!;
          expect(privateTrigger).toBeDefined();
          expect(dataTrigger).toBeDefined();
          // Trigger functions take no arguments, so both signature forms agree.
          const finding = (signature: string) =>
            `runtime role or PUBLIC can execute owner trigger function ${signature.replace("<data>", schema)}`;
          const expected = sorted([
            finding(privateTrigger.signature),
            finding(dataTrigger.signature),
          ]);
          await withExecute([privateTrigger.oid], `"${runtimeRole}"`, () =>
            withExecute([dataTrigger.oid], "public", async () => {
              const posture = await inspect();
              expect(sorted(evaluateRuntimeDatabasePosture(posture, options))).toEqual(expected);
              const { fatal, degraded } = classifyRuntimeDatabasePosture(posture, options);
              expect(fatal).toEqual([]);
              expect(sorted(degraded)).toEqual(expected);
            }),
          );
          expect(evaluateRuntimeDatabasePosture(await inspect(), options)).toEqual([]);
        } finally {
          await client.close();
        }
      },
      120_000,
    );

    realTest(
      "1989 revokes a restored owner trigger or seed grant, and rerunning it changes nothing",
      async () => {
        const state = () => database!.admin`
        select p.oid::int, p.proacl::text as acl
        from pg_proc p
        where p.proowner = (select relowner from pg_class where oid = ${`${schema}.sessions`}::regclass)
        order by 1`;
        const run = async () => {
          const notices: string[] = [];
          const migration = postgres(database!.ownerUrl, {
            max: 1,
            onnotice: (notice) => notices.push(String(notice.message)),
            connection: { search_path: schema },
          });
          try {
            await migration.begin(async (sql) => {
              await sql`select set_config('opengeni.migration_application_roles', ${JSON.stringify([runtimeRole])}, true)`;
              await sql.unsafe(REST_MIGRATION);
            });
          } finally {
            await migration.end();
          }
          return notices;
        };
        const before = await state();
        const triggers = (await ownerRoutines()).filter((routine) => routine.trigger);
        const restored = [
          triggers.find((routine) => routine.signature.startsWith("opengeni_private."))!.oid,
          triggers.find((routine) => routine.signature.startsWith("<data>."))!.oid,
          (
            await database!.admin<{ oid: number }[]>`select ${SEED}::regprocedure::oid::int as oid`
          )[0]!.oid,
        ];
        const names = (
          await database!.admin<{ name: string }[]>`
          select oid::regprocedure::text as name from pg_proc where oid = any(${restored}::oid[])`
        ).map((row) => row.name);
        await database!.admin.unsafe(
          names
            .map((name) => `grant execute on function ${name} to public, "${runtimeRole}"`)
            .join(";\n"),
        );
        expect(await run()).toContain("owner trigger EXECUTE: 3 revoked");
        const after = (await ownerRoutines()).filter((routine) => restored.includes(routine.oid));
        expect(after.filter((routine) => routine.runtime || routine.public)).toEqual([]);
        expect(await state()).toEqual(before);
        expect(await run()).toContain("owner trigger EXECUTE: 0 revoked");
        expect(await state()).toEqual(before);
      },
    );

    realTest("rerunning 1968 changes nothing", async () => {
      const state = () => database!.admin`
        select p.oid::int, md5(p.prosrc) as source, p.proacl::text as acl, p.proconfig::text as config
        from pg_proc p
        where p.proowner = (select relowner from pg_class where oid = ${`${schema}.sessions`}::regclass)
        order by 1`;
      const before = await state();
      const notices: string[] = [];
      const rerun = postgres(database!.ownerUrl, {
        max: 1,
        onnotice: (notice) => notices.push(String(notice.message)),
        connection: { search_path: schema },
      });
      try {
        await rerun.begin((sql) => sql.unsafe(MIGRATION));
      } finally {
        await rerun.end();
      }
      expect(notices).toContain(
        "owner trigger EXECUTE: 0 revoked, 0 definers wrapped, 0 left as they are",
      );
      expect(await state()).toEqual(before);
    });

    realTest(
      "role provisioning revokes a restored owner trigger grant and PUBLIC's default grant on a new trigger function",
      async () => {
        // As a later migration would create it: PUBLIC keeps its default grant.
        await owner!.unsafe(
          `create function ${schema}.provision_probe_trigger() returns trigger
           language plpgsql set search_path = pg_catalog, pg_temp as $$ begin return new; end $$`,
        );
        try {
          const triggers = (await ownerRoutines()).filter((routine) => routine.trigger);
          const probe = triggers.find(
            (routine) => routine.signature === "<data>.provision_probe_trigger()",
          )!;
          const restored = [
            triggers.find((routine) => routine.signature.startsWith("opengeni_private."))!,
            triggers.find(
              (routine) => routine.signature.startsWith("<data>.") && routine.oid !== probe.oid,
            )!,
          ];
          expect(probe.public).toBe(true);
          const names = (
            await database!.admin<{ name: string }[]>`
            select oid::regprocedure::text as name from pg_proc
            where oid = any(${restored.map((routine) => routine.oid)}::oid[])`
          ).map((row) => row.name);
          await database!.admin.unsafe(
            names
              .map((name) => `grant execute on function ${name} to public, "${runtimeRole}"`)
              .join(";\n"),
          );
          const oids = [probe.oid, ...restored.map((routine) => routine.oid)];
          const executable = async () =>
            (await ownerRoutines()).filter(
              (routine) => oids.includes(routine.oid) && (routine.runtime || routine.public),
            ).length;
          expect(await executable()).toBe(3);
          await provisionRoles(database!.adminUrl, {
            targetSchema: schema,
            appRole: runtimeRole,
            appPassword: decodeURIComponent(new URL(database!.appUrl).password),
            rlsStrategy: "force",
          });
          expect(await executable()).toBe(0);
        } finally {
          await owner!.unsafe(`drop function if exists ${schema}.provision_probe_trigger()`);
        }
      },
      180_000,
    );
  });
}
