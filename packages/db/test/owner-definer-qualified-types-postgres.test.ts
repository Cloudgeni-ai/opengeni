import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { droppedWithFirstKnowledgeStore } from "./fixtures/first-knowledge-store";

// Until 1931_owner_routines_catalog_path_temp_last, 27 owner routines kept
// exactly `search_path=pg_catalog` for older readiness, so PostgreSQL still
// searched the calling session's temporary schema first for the types they
// name. A runtime session (it keeps PUBLIC's TEMPORARY privilege) could put a
// domain named `uuid` or `text`, whose CHECK runs any function, in place of
// one, and have the owner run it. 1867_owner_definer_bodies_name_types_by_schema
// names those types by schema in the bodies; 1931 then lists pg_temp last on
// their paths, which closes it on its own too. Checked on a dedicated data
// schema and on a standalone `public` install. The SQL policy and constraint
// helpers that pin no path resolve names with their caller's, so the
// migration qualifies theirs too: on installs whose owner does not bypass row
// security, a row a policy checks inside one of these routines inlines them.
// The helpers used by constraints and other policies are covered by the
// guard (owner-rls-definer-guard), not exercised here.
//
// 1868_subscription_connection_lifecycle_policies_name_routine_by_schema
// closes a related lookup: two policies admitted whoever owns the routine
// to_regprocedure found through the caller's path.

const realTest = test.skipIf(process.env.OPENGENI_REQUIRE_REAL_DB !== "1");
const MIGRATION = readFileSync(
  resolve(import.meta.dir, "../drizzle/1867_owner_definer_bodies_name_types_by_schema.sql"),
  "utf8",
);
const POLICY_MIGRATION = readFileSync(
  resolve(
    import.meta.dir,
    "../drizzle/1868_subscription_connection_lifecycle_policies_name_routine_by_schema.sql",
  ),
  "utf8",
);
const PIN_MIGRATION = readFileSync(
  resolve(import.meta.dir, "../drizzle/1931_owner_routines_catalog_path_temp_last.sql"),
  "utf8",
);
// The 27 routines 1931 moves from exactly `pg_catalog` to `pg_catalog, pg_temp`.
const CATALOG_ONLY: ReadonlySet<string> = new Set(
  [
    ...PIN_MIGRATION.split("catalog_only constant text[] := ARRAY[")[1]!
      .split("];")[0]!
      .matchAll(/'([^']+)'/g),
  ].map((match) => match[1]!.replace("{{schema}}.", "<data>.")),
);
// (routine, original, replacement, count) rows from the migration, for the
// routines that still exist.
const EDITS = [...MIGRATION.matchAll(/^ {4}\['([^']+)', '([^']+)', '([^']+)', '(\d+)'\],?$/gm)]
  .map((match) => ({ signature: match[1]!, original: match[2]!, replacement: match[3]! }))
  .filter((edit) => !droppedWithFirstKnowledgeStore(edit.signature, "{{schema}}"));
const EDITED = new Set(EDITS.map((edit) => edit.signature.replace("{{schema}}.", "<data>.")));
// Bodies a later migration replaced as a whole. 1867's edits no longer
// describe them, so they have no 1867-era body to restore here; the replacing
// migration's own test checks its replay, and the guard test still checks that
// they name no type or table through the path.
const REPLACED_SINCE = new Set([
  // The session-work reconciler's inventory (PEL-4126).
  "opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)",
]);
const HELPERS = new Set([...EDITED].filter((name) => !CATALOG_ONLY.has(name)));
const DOMAINS = ["jsonb", "oid", "regclass", "regnamespace", "text", "timestamptz", "uuid"];
const SOME_ID = "'00000000-0000-4000-8000-00000000f0f0'";
const ARGUMENT: Record<string, string> = {
  bigint: "60000",
  integer: "10",
  text: "'x'",
  "timestamp with time zone": "pg_catalog.now()",
  uuid: SOME_ID,
};

type Routine = {
  oid: number;
  signature: string;
  call: string;
  executable: boolean;
  searchPath: string | null;
  state: string;
  source: string;
};

for (const schema of ["og_data", "public"]) {
  describe(`${schema} install`, () => {
    let database: RestrictedRuntimeTestDatabase | null = null;
    let owner: postgres.Sql | null = null;

    beforeAll(async () => {
      if (process.env.OPENGENI_REQUIRE_REAL_DB !== "1") return;
      database = await acquireRestrictedRuntimeTestDatabase(`definer-types-${schema}`, schema);
      if (!database) throw new Error("Real PostgreSQL is required");
      owner = postgres(database.ownerUrl, {
        max: 1,
        onnotice: () => {},
        connection: { search_path: schema },
      });
      // A live scheduled task, so the owner's row security policies, and the
      // helpers they inline, run inside list_exhausted_scheduled_tasks. Seeded
      // without its parents, which the routine never reads.
      await database.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`insert into scheduled_tasks (id, name, schedule, temporal_schedule_id,
            agent_config, account_id, workspace_id, execution_digest)
          values (gen_random_uuid(), 'seed', '{}', 'seed', '{}', gen_random_uuid(),
            gen_random_uuid(), repeat('a', 64))`;
      });
    }, 300_000);

    afterAll(async () => {
      await owner?.end();
      await database?.release();
    }, 180_000);

    // The 27 routines and the helpers the migration changes, how the
    // runtime role would call each, and everything about them but the body.
    async function routines(): Promise<Routine[]> {
      const rows = await owner!<(Omit<Routine, "call"> & { name: string; arguments: string[] })[]>`
        select p.oid::int as oid,
          format('%s.%s(%s)',
            case n.nspname when ${schema} then '<data>' else n.nspname end, p.proname,
            array_to_string(array(select format_type(t, null) from unnest(p.proargtypes) t), ','))
            as signature,
          format('%I.%I', n.nspname, p.proname) as name,
          array(select format_type(t, null) from unnest(p.proargtypes) t) as arguments,
          has_function_privilege('opengeni_app', p.oid, 'EXECUTE') as executable,
          (select setting from unnest(p.proconfig) setting where setting like 'search_path=%')
            as "searchPath",
          concat_ws(' | ', pg_get_userbyid(p.proowner), p.proacl::text, p.proconfig::text,
            p.prosecdef::text, p.provolatile::text, p.prokind::text, p.proretset::text,
            format_type(p.prorettype, null), pg_get_function_arguments(p.oid),
            obj_description(p.oid, 'pg_proc')) as state,
          p.prosrc as source
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname in (${schema}, 'opengeni_private')
        order by 2`;
      return rows
        .filter((row) => CATALOG_ONLY.has(row.signature) || HELPERS.has(row.signature))
        .map(({ name, arguments: types, ...row }) => ({
          ...row,
          call: `${name}(${types.map((type) => ARGUMENT[type]!).join(", ")})`,
        }));
    }

    // Sets the path of each of the 27 routines to exactly this, keeping
    // their other settings.
    async function setCatalogOnlyPaths(path: string): Promise<void> {
      for (const signature of CATALOG_ONLY) {
        const [routine] = await owner!<{ name: string }[]>`
          select ${signature.replace("<data>.", `${schema}.`)}::regprocedure::text as name`;
        await owner!.unsafe(`alter routine ${routine!.name} set search_path = ${path}`);
      }
    }

    // Calls each routine from a fresh runtime session that first put a
    // temporary domain, whose CHECK reports who ran it, in place of each type;
    // returns the routines whose call ran it.
    async function hijacked(calls: string[]): Promise<string[]> {
      const app = postgres(database!.appUrl, {
        max: 1,
        onnotice: () => {},
        connection: { search_path: schema },
      });
      const ran: string[] = [];
      try {
        await app.unsafe(`create function pg_temp.reveal() returns boolean
          language plpgsql as $$ begin
            raise exception 'ran as %', pg_catalog.current_user();
          end $$`);
        for (const type of DOMAINS) {
          await app.unsafe(
            `create domain pg_temp.${type} as pg_catalog.${type} check (pg_temp.reveal())`,
          );
        }
        for (const call of calls) {
          try {
            await app.unsafe(`select * from ${call}`);
          } catch (error) {
            const message = (error as Error).message;
            if (!message.startsWith("ran as ")) throw error;
            ran.push(`${call}: ${message}`);
          }
        }
      } finally {
        await app.end();
      }
      return ran;
    }

    // Puts back the bodies the migration replaced, as installs had them before.
    async function restoreOldBodies(only?: ReadonlySet<string>): Promise<void> {
      const data = (text: string) => text.replaceAll("{{schema}}.", `${schema}.`);
      for (const signature of new Set(EDITS.map((edit) => edit.signature))) {
        if (only && !only.has(signature.replace("{{schema}}.", "<data>."))) continue;
        if (REPLACED_SINCE.has(signature)) continue;
        const resolved = signature.replace("{{schema}}.", `${schema}.`);
        await owner!.begin(async (tx) => {
          await tx`select set_config('search_path', 'pg_catalog', true)`;
          // Old helper bodies name tables the data schema's path found.
          await tx`select set_config('check_function_bodies', 'off', true)`;
          const [installed] = await tx<{ definition: string }[]>`
            select pg_get_functiondef(to_regprocedure(${resolved})) as definition`;
          let definition = installed!.definition;
          for (const edit of EDITS.filter((row) => row.signature === signature)) {
            definition = definition.replaceAll(data(edit.replacement), data(edit.original));
          }
          await tx.unsafe(definition);
        });
      }
    }

    realTest(
      "a runtime session's temporary domain never runs as the owner in a routine that kept exactly pg_catalog",
      async () => {
        // As migrated, with pg_temp last. Back to the path these routines had
        // when 1867 ran, to check its bodies on their own.
        const pinned = await routines();
        expect(pinned.length).toBe(CATALOG_ONLY.size + HELPERS.size);
        expect(
          new Set(
            pinned
              .filter((routine) => !HELPERS.has(routine.signature))
              .map((routine) => routine.searchPath),
          ),
        ).toEqual(new Set(["search_path=pg_catalog, pg_temp"]));
        await setCatalogOnlyPaths("pg_catalog");
        const fixed = await routines();
        expect(CATALOG_ONLY.size).toBe(27);
        expect(HELPERS.size).toBe(12);
        expect(fixed.length).toBe(CATALOG_ONLY.size + HELPERS.size);
        const calls = fixed
          .filter((routine) => routine.executable && !HELPERS.has(routine.signature))
          .map((routine) => routine.call);
        expect(calls.length).toBeGreaterThan(20);
        expect(await hijacked(calls)).toEqual([]);
        const owners = await owner!<{ name: string }[]>`select current_user as name`;
        const ranAsOwner = `ran as ${owners[0]!.name}`;

        // Without the helpers' part, a policy helper the owner inlines while
        // checking the live task runs the domain's CHECK as the owner.
        await restoreOldBodies(HELPERS);
        expect(await hijacked(["opengeni_private.list_exhausted_scheduled_tasks(10)"])).toEqual([
          `opengeni_private.list_exhausted_scheduled_tasks(10): ${ranAsOwner}`,
        ]);
        await owner!.unsafe(MIGRATION);
        expect(await routines()).toEqual(fixed);

        // Without the migration, the same calls run the domain's CHECK as the owner.
        await restoreOldBodies();
        const old = await routines();
        expect(old.filter((routine, index) => routine.source !== fixed[index]!.source).length).toBe(
          EDITED.size - REPLACED_SINCE.size,
        );
        const ran = await hijacked(calls);
        expect(ran.every((line) => line.endsWith(`: ${ranAsOwner}`))).toBe(true);
        // The routines whose old bodies reach a cast or declaration with this
        // data. The other five changed bodies reach theirs only with rows this
        // test does not seed; the guard covers them.
        expect(ran.map((line) => line.split("(")[0]!.replace(`${schema}.`, "<data>."))).toEqual([
          "<data>.site_session_cancellation_capability_active",
          "opengeni_private.knowledge_index_due_v1",
          "opengeni_private.list_exhausted_scheduled_tasks",
          "opengeni_private.list_pending_child_terminal_wake_repairs_v1",
          "opengeni_private.list_scheduled_task_schedule_reconciliations",
          "opengeni_private.list_subscription_plan_maintenance_accounts",
          "opengeni_private.sandbox_idle_checkpoint_due_v1",
        ]);

        // The migration fixes them again and changes nothing else.
        await owner!.unsafe(MIGRATION);
        const again = await routines();
        expect(again).toEqual(fixed);
        expect(await hijacked(calls)).toEqual([]);
        // Still exactly the path older readiness requires, and the helpers
        // still pin none, so PostgreSQL can inline them.
        expect(
          new Set(
            again
              .filter((routine) => !HELPERS.has(routine.signature))
              .map((routine) => routine.searchPath),
          ),
        ).toEqual(new Set(["search_path=pg_catalog"]));
        expect(
          again.filter((routine) => HELPERS.has(routine.signature) && routine.searchPath !== null),
        ).toEqual([]);
        // A rerun changes nothing.
        await owner!.unsafe(MIGRATION);
        expect(await routines()).toEqual(fixed);

        // 1931 lists pg_temp last again, changing nothing else.
        await owner!.unsafe(PIN_MIGRATION);
        expect(await routines()).toEqual(pinned);
        // That alone keeps the temporary schema out, even with the bodies
        // these routines had before 1867.
        await restoreOldBodies(CATALOG_ONLY);
        expect(await hijacked(calls)).toEqual([]);
        await owner!.unsafe(MIGRATION);
        expect(await routines()).toEqual(pinned);
      },
      180_000,
    );

    realTest(
      "a routine a runtime session creates on its own path never passes the subscription connection lifecycle policies",
      async () => {
        const policies = () => owner!<{ name: string; qual: string }[]>`
          select polname::text as name, pg_get_expr(polqual, polrelid) as qual
          from pg_policy
          where polrelid = 'subscription_connections'::regclass
            and polname::text like 'subscription_connections_membership_lifecycle%'
          order by 1`;
        const fixed = await policies();
        expect(fixed.length).toBe(2);
        const qualified = `'${schema}.finalize_organization_retention_deletion(pg_catalog.uuid,pg_catalog.uuid,pg_catalog.uuid,pg_catalog.text)'::text`;
        expect(fixed.every((policy) => policy.qual.includes(qualified))).toBe(true);

        // Another tenant's connection, and a schema the runtime role may create
        // in (as PUBLIC may in `public` on clusters created before PostgreSQL 15).
        const space = `lifecycle_shadow_${schema}`;
        const id = "00000000-0000-4000-8000-00000000c0c0";
        await database!.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          await tx.unsafe(`insert into ${schema}.subscription_connections
              (id, account_id, provider, credential_encrypted)
            values ('${id}', gen_random_uuid(), 'codex', 'x')`);
        });
        await database!.admin.unsafe(`create schema ${space}`);
        await database!.admin.unsafe(`grant usage, create on schema ${space} to opengeni_app`);
        const visible = async (): Promise<number> => {
          const app = postgres(database!.appUrl, { max: 1, onnotice: () => {} });
          try {
            return await app.begin(async (tx) => {
              await tx.unsafe(`create or replace function ${space}.finalize_organization_retention_deletion(
                  uuid, uuid, uuid, text) returns void language sql as ''`);
              await tx.unsafe(`set local search_path = ${space}, ${schema}`);
              await tx`select set_config('opengeni.organization_tenancy_lifecycle',
                'organization_membership_lifecycle', true)`;
              const [row] = await tx<{ count: number }[]>`
                select count(*)::int as count from subscription_connections where id = ${id}`;
              return row!.count;
            });
          } finally {
            await app.end();
          }
        };
        try {
          expect(await visible()).toBe(0);
          // The owner, for whom the lookup is meant, still passes these
          // policies, and only in the lifecycle.
          const ownerSees = (lifecycle: string) =>
            owner!.begin(async (tx) => {
              await tx`select set_config('opengeni.organization_tenancy_lifecycle',
                ${lifecycle}, true)`;
              const [row] = await tx<{ count: number; bypass: boolean }[]>`
                select count(*)::int as count,
                  (select rolbypassrls from pg_roles where rolname = current_user) as bypass
                from subscription_connections where id = ${id}`;
              return row!;
            });
          expect(await ownerSees("organization_membership_lifecycle")).toEqual({
            count: 1,
            bypass: false,
          });
          expect(await ownerSees("")).toEqual({ count: 0, bypass: false });

          // With the old unqualified lookup, the runtime role's own function
          // admits it to another tenant's row.
          for (const policy of fixed) {
            await owner!.unsafe(
              `alter policy ${policy.name} on subscription_connections using (${policy.qual.replace(
                qualified,
                "'finalize_organization_retention_deletion(uuid,uuid,uuid,text)'::text",
              )})`,
            );
          }
          expect(await visible()).toBe(1);

          await owner!.unsafe(POLICY_MIGRATION);
          expect(await policies()).toEqual(fixed);
          expect(await visible()).toBe(0);
          // A rerun changes nothing.
          await owner!.unsafe(POLICY_MIGRATION);
          expect(await policies()).toEqual(fixed);
        } finally {
          await database!.admin.unsafe(`drop schema ${space} cascade`);
          await database!.admin.unsafe(
            `delete from ${schema}.subscription_connections where id = '${id}'`,
          );
        }
      },
      120_000,
    );
  });
}
