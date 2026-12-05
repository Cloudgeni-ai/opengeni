import { afterAll, beforeAll, expect, test } from "bun:test";
import postgres from "postgres";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";

// An owner SECURITY DEFINER resolves table and type names in the calling
// session's temporary schema first unless its search_path lists pg_temp last
// (1858). The runtime role keeps PUBLIC's TEMPORARY privilege, so a runtime
// session could otherwise put its own table in place of one the routine reads
// and have the owner return or act on its rows.

const realTest = test.skipIf(process.env.OPENGENI_REQUIRE_REAL_DB !== "1");
const forged = "00000000-0000-4000-8000-00000000f0f0";
let database: RestrictedRuntimeTestDatabase | null = null;
let app: postgres.Sql | null = null;

beforeAll(async () => {
  if (process.env.OPENGENI_REQUIRE_REAL_DB !== "1") return;
  database = await acquireRestrictedRuntimeTestDatabase("owner-definer-temp-schema", "og_data");
  if (!database) throw new Error("Real PostgreSQL is required");
  // One connection, so the temporary tables below belong to the session that
  // calls the routines.
  app = postgres(database.appUrl, {
    max: 1,
    onnotice: () => {},
    connection: { search_path: database.schema },
  });
}, 180_000);

afterAll(async () => {
  await app?.end();
  await database?.release();
}, 180_000);

realTest(
  "a runtime session's temporary table never stands in for a table an owner definer reads",
  async () => {
    // Same names and columns as the real tables, holding one forged row each.
    await app!`create temporary table event_source_feeds (
    source_id uuid, workspace_id uuid, next_action_at timestamptz, lease_until timestamptz)`;
    await app!`insert into event_source_feeds
    values (${forged}, ${forged}, now() - interval '1 hour', null)`;
    await app!`create temporary table workspaces (id uuid, sandbox_viewer_force_drain_reason text)`;
    await app!`insert into workspaces values (${forged}, 'forged')`;
    // Readable by the owner, as an attacker would make them.
    await app!`grant select on event_source_feeds, workspaces to public`;
    // The runtime session itself does see its own temporary tables.
    expect([...(await app!`select source_id::text from event_source_feeds`)]).toEqual([
      { source_id: forged },
    ]);

    // A routine whose pinned path names the data schema (captured FROM CURRENT).
    const feeds = await app!<{ source_id: string }[]>`
    select source_id::text from opengeni_private.list_due_event_source_feeds_v1(10)`;
    // A routine that pinned no path and so used the caller's.
    const drains = await app!<{ workspace_id: string }[]>`
    select workspace_id::text from opengeni_private.list_sandbox_viewer_force_drain_workspaces()`;
    // The real tables are empty, so the owner must return nothing.
    expect([...feeds]).toEqual([]);
    expect([...drains]).toEqual([]);

    const paths = await database!.admin<{ routine: string; path: string }[]>`
    select p.proname as routine,
      (select setting from unnest(p.proconfig) setting where setting like 'search_path=%') as path
    from pg_proc p
    where p.oid in (
      'opengeni_private.list_due_event_source_feeds_v1(integer)'::regprocedure,
      'opengeni_private.list_sandbox_viewer_force_drain_workspaces()'::regprocedure)
    order by 1`;
    expect([...paths]).toEqual([
      {
        routine: "list_due_event_source_feeds_v1",
        path: "search_path=og_data, opengeni_private, public, pg_temp",
      },
      {
        routine: "list_sandbox_viewer_force_drain_workspaces",
        path: "search_path=pg_catalog, og_data, pg_temp",
      },
    ]);
  },
  120_000,
);
