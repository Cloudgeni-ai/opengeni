import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb } from "../src/database";
import { evaluateRuntimeDatabasePosture } from "../src/runtime-posture/contract";
import { inspectRuntimeDatabasePosture } from "../src/runtime-posture/inspection";
import { droppedWithFirstKnowledgeStore } from "./fixtures/first-knowledge-store";

// A routine the migration owner owns resolves table, view and type names in
// the calling session's temporary schema first unless its search_path lists
// pg_temp last (1866_owner_routines_temp_schema_last). The runtime role keeps PUBLIC's TEMPORARY privilege, so
// a runtime session could otherwise put its own table in place of one an owner
// definer reads, or its own domain, whose CHECK runs any function, in place of
// a type a definer or a helper running inside one uses, and have the owner run
// it. Checked on a dedicated data schema and on a standalone `public` install,
// whose paths differ.
//
// 1931_owner_routines_catalog_path_temp_last does the same for the 27 routines
// 1866 left at exactly `pg_catalog` for older readiness, and sweeps every
// other owner routine that pins a path without pg_temp last.

const realTest = test.skipIf(process.env.OPENGENI_REQUIRE_REAL_DB !== "1");
const forged = "00000000-0000-4000-8000-00000000f0f0";
const MIGRATION = readFileSync(
  resolve(import.meta.dir, "../drizzle/1866_owner_routines_temp_schema_last.sql"),
  "utf8",
);
const PIN_MIGRATION = readFileSync(
  resolve(import.meta.dir, "../drizzle/1931_owner_routines_catalog_path_temp_last.sql"),
  "utf8",
);

// The routines 1931 moves from exactly `pg_catalog` to `pg_catalog, pg_temp`.
function catalogOnlyRoutines(schema: string): string[] {
  return [
    ...PIN_MIGRATION.split("catalog_only constant text[] := ARRAY[")[1]!
      .split("];")[0]!
      .matchAll(/'([^']+)'/g),
  ].map((match) => match[1]!.replaceAll("{{schema}}.", `${schema}.`));
}

// The signatures the migration lists, with this install's schema.
function listedRoutines(schema: string): string[] {
  return [...MIGRATION.matchAll(/^ {4}'([^']+)',?$/gm)]
    .map((match) => match[1]!.replaceAll("{{schema}}.", `${schema}.`))
    .filter((routine) => !droppedWithFirstKnowledgeStore(routine, schema));
}

// The routines the migration moves from exactly `pg_catalog` to `pg_catalog,
// <schema>, pg_temp`, the other path older readiness accepts for them.
const CATALOG_SCHEMA = new Set(
  [
    ...MIGRATION.split("catalog_schema constant text[] := ARRAY[")[1]!
      .split("];")[0]!
      .matchAll(/'([^']+)'/g),
  ].map((match) => match[1]!),
);

for (const schema of ["og_data", "public"]) {
  describe(`${schema} install`, () => {
    let database: RestrictedRuntimeTestDatabase | null = null;
    let app: postgres.Sql | null = null;
    let owner: postgres.Sql | null = null;

    beforeAll(async () => {
      if (process.env.OPENGENI_REQUIRE_REAL_DB !== "1") return;
      database = await acquireRestrictedRuntimeTestDatabase(`routine-temp-${schema}`, schema);
      if (!database) throw new Error("Real PostgreSQL is required");
      // One connection, so the temporary objects below belong to the session
      // that calls the routines.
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
    }, 300_000);

    afterAll(async () => {
      await app?.end();
      await owner?.end();
      await database?.release();
    }, 180_000);

    realTest(
      "a runtime session's temporary table never stands in for a table an owner definer reads",
      async () => {
        await app!.begin(async (tx) => {
          // Same names and columns as the real tables, holding one forged row each.
          await tx`create temporary table event_source_feeds (
            source_id uuid, workspace_id uuid, next_action_at timestamptz, lease_until timestamptz)
            on commit drop`;
          await tx`insert into event_source_feeds
            values (${forged}, ${forged}, now() - interval '1 hour', null)`;
          await tx`create temporary table workspaces (id uuid, sandbox_viewer_force_drain_reason text)
            on commit drop`;
          await tx`insert into workspaces values (${forged}, 'forged')`;
          // Readable by the owner, as an attacker would make them.
          await tx`grant select on event_source_feeds, workspaces to public`;
          expect([...(await tx`select source_id::text from event_source_feeds`)]).toEqual([
            { source_id: forged },
          ]);
          // A routine whose pinned path names the data schema (captured FROM CURRENT).
          const feeds = await tx`
            select source_id::text from opengeni_private.list_due_event_source_feeds_v1(10)`;
          // A routine that pinned no path and so used the caller's.
          const drains = await tx`
            select workspace_id::text
            from opengeni_private.list_sandbox_viewer_force_drain_workspaces()`;
          // The real tables are empty, so the owner must return nothing.
          expect([...feeds]).toEqual([]);
          expect([...drains]).toEqual([]);
        });
      },
      120_000,
    );

    realTest(
      "a runtime session's temporary domain never runs as the owner inside a helper a definer calls",
      async () => {
        // count_queued_turns is a definer with pg_temp last; the claim helper it
        // calls is an invoker routine with its own path, so it runs as the
        // owner under that path and declares a uuid variable.
        await app!.begin(async (tx) => {
          await tx.unsafe(`create function pg_temp.reveal(pg_catalog.uuid) returns boolean
            language plpgsql as $$ begin
              raise exception 'ran as %', pg_catalog.current_user();
            end $$`);
          await tx.unsafe(
            `create domain pg_temp.uuid as pg_catalog.uuid check (pg_temp.reveal(value))`,
          );
          // The domain's CHECK would raise "ran as <owner>" had the helper used it.
          const counted = await tx`select * from opengeni_private.count_queued_turns()`;
          expect(counted.length).toBeGreaterThan(0);
          await tx.unsafe(`drop domain pg_temp.uuid`);
          await tx.unsafe(`drop function pg_temp.reveal(pg_catalog.uuid)`);
        });
      },
      120_000,
    );

    realTest(
      "a PL/pgSQL routine a runtime session runs first never keeps its temporary type",
      async () => {
        // PL/pgSQL resolves declared variable types on a routine's first call
        // in a session and keeps them, so the path in force at that call
        // decides them for any owner definer that calls it later in the
        // session. This one pinned no path and declares jsonb variables; the
        // runtime role may call it, and three owner definers do.
        await app!.begin(async (tx) => {
          await tx.unsafe(`create function pg_temp.reveal(pg_catalog.jsonb) returns boolean
            language plpgsql as $$ begin
              raise exception 'ran as %', pg_catalog.current_user();
            end $$`);
          await tx.unsafe(
            `create domain pg_temp.jsonb as pg_catalog.jsonb check (pg_temp.reveal(value))`,
          );
          // The domain's CHECK would raise "ran as <runtime role>" here, and
          // later as the owner inside a definer, had the routine used it.
          const [checked] = await tx.unsafe(
            `select ${schema}.subscription_personal_authority_v2_valid('{}'::pg_catalog.jsonb) as ok`,
          );
          expect(checked!.ok).toBe(false);
          await tx.unsafe(`drop domain pg_temp.jsonb`);
          await tx.unsafe(`drop function pg_temp.reveal(pg_catalog.jsonb)`);
        });
      },
      120_000,
    );

    realTest(
      "each listed routine keeps its path with pg_temp appended, and a rerun changes nothing",
      async () => {
        const routines = listedRoutines(schema);
        // 501 in the migration, 16 of them dropped since.
        expect(routines.length).toBe(485);
        expect(CATALOG_SCHEMA.size).toBe(20);
        const settings = async () => [
          ...(await database!.admin<{ routine: string; path: string | null }[]>`
              select p.oid::regprocedure::text as routine,
                (select substr(setting, 13) from unnest(p.proconfig) setting
                  where setting like 'search_path=%') as path
              from pg_proc p
              where p.oid = any(${routines}::regprocedure[])
              order by 1`),
        ];
        const pinned = await settings();
        expect(pinned).toHaveLength(routines.length);
        for (const { routine, path } of pinned) {
          // pg_temp exactly once, last, after at least one other schema.
          expect(`${routine}: ${path}`).toMatch(
            /: (?!.*\bpg_temp\b.*, pg_temp$)(?!pg_temp\b).*, pg_temp$/,
          );
        }
        // These take exactly the other path older readiness accepts for them.
        for (const { routine, path } of pinned.filter(({ routine: name }) =>
          CATALOG_SCHEMA.has(name.replace(`${schema}.`, "{{schema}}.")),
        )) {
          expect(`${routine}: ${path}`).toBe(`${routine}: pg_catalog, ${schema}, pg_temp`);
        }
        // Rerunning changes nothing.
        await owner!.unsafe(MIGRATION);
        expect(await settings()).toEqual(pinned);
        // Taking pg_temp off every routine (and back to `pg_catalog` for the
        // routines above) and migrating again restores exactly the same paths.
        await database!.admin.begin(async (tx) => {
          for (const { routine, path } of pinned) {
            await setPath(
              tx,
              routine,
              CATALOG_SCHEMA.has(routine.replace(`${schema}.`, "{{schema}}."))
                ? "pg_catalog"
                : path!.replace(/, pg_temp$/, ""),
            );
          }
        });
        await owner!.unsafe(MIGRATION);
        expect(await settings()).toEqual(pinned);
      },
      300_000,
    );

    realTest(
      "a path that lists pg_temp anywhere but last is left alone with a warning",
      async () => {
        const routine = "opengeni_private.list_due_event_source_feeds_v1(integer)";
        const pathOf = async (): Promise<string> => {
          const [row] = await database!.admin<{ path: string }[]>`
          select substr(setting, 13) as path
          from pg_proc p, unnest(p.proconfig) setting
          where p.oid = ${routine}::regprocedure and setting like 'search_path=%'`;
          return row!.path;
        };
        const path = await pathOf();
        await database!.admin.begin((tx) => setPath(tx, routine, `pg_temp, ${path}`));
        const warnings: string[] = [];
        const warned = postgres(database!.ownerUrl, {
          max: 1,
          onnotice: (notice) => warnings.push(String(notice.message)),
          connection: { search_path: schema },
        });
        try {
          await warned.unsafe(MIGRATION);
          expect(await pathOf()).toBe(`pg_temp, ${path}`);
          const missing = /^owner routine (.+) is missing; left alone$/u;
          expect(
            warnings.filter(
              (message) =>
                message.includes("left alone") &&
                !droppedWithFirstKnowledgeStore(missing.exec(message)?.[1] ?? "", schema),
            ),
          ).toEqual([expect.stringContaining("lists pg_temp other than once and last")]);
        } finally {
          await warned.end();
          await database!.admin.begin((tx) => setPath(tx, routine, path));
        }
      },
    );

    // Every routine outside the system schemas: who owns it, who may run it,
    // its settings and its body.
    const routineState = async () => [
      ...(await database!.admin<{ routine: string; state: string }[]>`
        select p.oid::regprocedure::text as routine,
          concat_ws(' | ', pg_get_userbyid(p.proowner), p.proacl::text, p.proconfig::text,
            p.prosecdef::text, p.provolatile::text, md5(p.prosrc)) as state
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_'
        order by 1`),
    ];

    realTest(
      "1931 lists pg_temp last on the routines that kept exactly pg_catalog, keeping their other settings",
      async () => {
        const routines = catalogOnlyRoutines(schema);
        expect(routines.length).toBe(27);
        const configs = async () =>
          Object.fromEntries(
            (
              await database!.admin<{ routine: string; config: string[] }[]>`
                select p.oid::regprocedure::text as routine, p.proconfig as config
                from pg_proc p
                where p.oid = any(${routines}::regprocedure[])
                order by 1`
            ).map((row) => [row.routine.replace(`${schema}.`, "<data>."), row.config]),
          );
        const migrated = await configs();
        expect(Object.keys(migrated)).toHaveLength(27);
        expect(
          Object.entries(migrated).filter(
            ([, config]) => !config.includes("search_path=pg_catalog, pg_temp"),
          ),
        ).toEqual([]);
        // The two that carry other settings keep them, in place.
        expect(
          migrated[
            "opengeni_private.list_pending_child_terminal_wake_repairs_v1(integer,uuid,uuid)"
          ],
        ).toEqual([
          "search_path=pg_catalog, pg_temp",
          "plan_cache_mode=force_generic_plan",
          "join_collapse_limit=1",
        ]);
        expect(
          migrated["opengeni_private.list_quiescence_receipt_wake_repairs_v1(integer,uuid,uuid)"],
        ).toEqual(["search_path=pg_catalog, pg_temp", "plan_cache_mode=force_generic_plan"]);
        const state = await routineState();

        // A rerun changes nothing anywhere.
        await owner!.unsafe(PIN_MIGRATION);
        expect(await routineState()).toEqual(state);

        // From the path production had before (exactly `pg_catalog`), the
        // migration gives exactly the same result.
        await database!.admin.begin(async (tx) => {
          for (const routine of routines) await setPath(tx, routine, "pg_catalog");
        });
        expect(
          Object.values(await configs()).filter(
            (config) => !config.includes("search_path=pg_catalog"),
          ),
        ).toEqual([]);
        await owner!.unsafe(PIN_MIGRATION);
        expect(await routineState()).toEqual(state);
      },
      300_000,
    );

    realTest(
      "1931 appends pg_temp to any other owner routine still without it, and leaves odd paths alone",
      async () => {
        const pathOf = async (routine: string): Promise<string> => {
          const [row] = await database!.admin<{ path: string }[]>`
            select substr(setting, 13) as path
            from pg_proc p, unnest(p.proconfig) setting
            where p.oid = ${routine}::regprocedure and setting like 'search_path=%'`;
          return row!.path;
        };
        // One 1866 would have appended pg_temp to, and one of its probes.
        const swept = "opengeni_private.list_due_event_source_feeds_v1(integer)";
        const probe = "opengeni_private.maintenance_probe_sessions_sync()";
        // Two of the 27 whose path is no longer exactly `pg_catalog`.
        const tempFirst = "opengeni_private.session_workflow_wakes_due_v1()";
        const widened = "opengeni_private.sandbox_lease_reaper_due_v1()";
        // One that names a session's own temporary schema outright.
        const sessionTemp = "opengeni_private.list_due_workspace_pause_timers(integer)";
        const original = {
          swept: await pathOf(swept),
          probe: await pathOf(probe),
          tempFirst: await pathOf(tempFirst),
          widened: await pathOf(widened),
          sessionTemp: await pathOf(sessionTemp),
        };
        expect(original.swept).toMatch(/, pg_temp$/);
        expect(original.probe).toBe(`pg_catalog, ${schema}, pg_temp`);
        expect(original.tempFirst).toBe("pg_catalog, pg_temp");
        const state = await routineState();
        await database!.admin.begin(async (tx) => {
          await setPath(tx, swept, original.swept.replace(/, pg_temp$/, ""));
          await setPath(tx, probe, "pg_catalog");
          await setPath(tx, tempFirst, "pg_temp, pg_catalog");
          await setPath(tx, widened, `pg_catalog, ${schema}`);
          await setPath(tx, sessionTemp, "pg_catalog, pg_temp_3");
        });
        const warnings: string[] = [];
        const warned = postgres(database!.ownerUrl, {
          max: 1,
          onnotice: (notice) => warnings.push(String(notice.message)),
          connection: { search_path: schema },
        });
        try {
          await warned.unsafe(PIN_MIGRATION);
          expect(await pathOf(swept)).toBe(original.swept);
          expect(await pathOf(probe)).toBe(original.probe);
          expect(await pathOf(tempFirst)).toBe("pg_temp, pg_catalog");
          // A listed routine whose path drifted gets pg_temp appended too.
          expect(await pathOf(widened)).toBe(`pg_catalog, ${schema}, pg_temp`);
          expect(await pathOf(sessionTemp)).toBe("pg_catalog, pg_temp_3");
          expect(warnings.filter((message) => message.includes("left alone")).sort()).toEqual([
            expect.stringContaining(
              "list_due_workspace_pause_timers(integer) lists pg_temp other than once and last",
            ),
            expect.stringContaining(
              "session_workflow_wakes_due_v1() lists pg_temp other than once and last",
            ),
          ]);
          expect(warnings).toContainEqual(
            "2 owner routines were left without pg_temp last; see the warnings above",
          );
        } finally {
          await warned.end();
          await database!.admin.begin(async (tx) => {
            await setPath(tx, tempFirst, original.tempFirst);
            await setPath(tx, widened, original.widened);
            await setPath(tx, sessionTemp, original.sessionTemp);
          });
        }
        expect(await routineState()).toEqual(state);
      },
      120_000,
    );

    realTest(
      "1931 leaves a missing, re-owned, unpinned or unparseable routine alone with a warning",
      async () => {
        const [missing, reowned, unpinned] = catalogOnlyRoutines(schema);
        const unparseable = "opengeni_private.list_due_event_source_feeds_v1(integer)";
        const state = await routineState();
        const warnings: string[] = [];
        const admin = postgres(database!.adminUrl, {
          max: 1,
          onnotice: (notice) => warnings.push(String(notice.message)),
          connection: { search_path: schema },
        });
        const rollback = new Error("roll back");
        try {
          await admin
            .begin(async (tx) => {
              const name = missing!.split("(")[0]!.split(".").pop()!;
              await tx.unsafe(`alter routine ${missing} rename to ${name}_renamed`);
              await tx.unsafe(`alter routine ${reowned} owner to current_user`);
              await tx.unsafe(`alter routine ${unpinned} reset search_path`);
              // PostgreSQL accepts a quoted name with a comma; the migration
              // cannot split it safely.
              await tx.unsafe(
                `alter routine ${unparseable} set search_path = pg_catalog, "odd,name"`,
              );
              await tx.unsafe(PIN_MIGRATION);
              throw rollback;
            })
            .catch((error: unknown) => {
              if (error !== rollback) throw error;
            });
        } finally {
          await admin.end();
        }
        expect(warnings.filter((message) => message.includes("left alone")).sort()).toEqual(
          [
            `owner routine ${missing} is missing; left alone`,
            `${reowned} is no longer owned by the migration owner; left alone`,
            `${unpinned} no longer pins a search_path; left alone`,
            `${unparseable} has a search_path this migration cannot parse: pg_catalog, "odd,name"; left alone`,
          ].sort(),
        );
        expect(warnings).toContainEqual(
          "4 owner routines were left without pg_temp last; see the warnings above",
        );
        expect(await routineState()).toEqual(state);
      },
      120_000,
    );

    realTest(
      "readiness rejects a catalog routine or probe helper whose path lacks pg_temp last",
      async () => {
        // From the release after 1931 readiness accepts only the paths 1866 and
        // 1931 give them, so an install where 1931 left one alone fails readiness.
        const options = { rlsStrategy: "force" as const, targetSchema: schema };
        const client = createDb(database!.appUrl, { searchPath: schema, max: 1 });
        const findings = async () =>
          evaluateRuntimeDatabasePosture(
            await inspectRuntimeDatabasePosture(client.db, options),
            options,
          );
        const withPath = async (routine: string, path: string, original: string) => {
          await database!.admin.begin((tx) => setPath(tx, routine, path));
          try {
            return await findings();
          } finally {
            await database!.admin.begin((tx) => setPath(tx, routine, original));
          }
        };
        const due = "opengeni_private.knowledge_index_due_v1(text,integer)";
        const probe = "opengeni_private.maintenance_probe_sessions_sync()";
        const probePath = `pg_catalog, ${schema}, pg_temp`;
        const probeFinding =
          "maintenance probe helper maintenance_probe_sessions_sync() is missing or unsafe";
        try {
          expect(await findings()).toEqual([]);
          expect(await withPath(due, "pg_catalog", "pg_catalog, pg_temp")).toEqual([
            "maintenance work check knowledge_index_due_v1(text, integer) is missing or has unsafe posture",
          ]);
          expect(await withPath(probe, "pg_catalog", probePath)).toEqual([probeFinding]);
          expect(await withPath(probe, "pg_catalog, pg_temp", probePath)).toEqual([probeFinding]);
          expect(await findings()).toEqual([]);
        } finally {
          await client.close();
        }
      },
      120_000,
    );
  });
}

// Pin a routine's path to exactly this text, as the migration does.
async function setPath(tx: postgres.TransactionSql, routine: string, path: string) {
  // Resolve under the current path, then render fully qualified.
  const [resolved] = await tx<{ oid: string; original: string }[]>`
    select ${routine}::regprocedure::oid::int8::text as oid,
      current_setting('search_path') as original`;
  await tx`select set_config('search_path', 'pg_catalog', true)`;
  const [rendered] = await tx<{ statement: string }[]>`
    select format('alter routine %s set search_path from current', ${resolved!.oid}::oid::regprocedure)
      as statement`;
  await tx`select set_config('search_path', ${path}, true)`;
  await tx.unsafe(rendered!.statement);
  await tx`select set_config('search_path', ${resolved!.original}, true)`;
}
