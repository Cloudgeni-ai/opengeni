// A turn updates its session row many times. PostgreSQL writes such an update
// beside the old version, without an entry in every index of the table, as long
// as no index contains a changed column and the page has room for it.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import postgres from "postgres";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  createSession,
  withWorkspaceSessionActivityRls,
  type DbClient,
} from "../src/index";
import { sql } from "drizzle-orm";

const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let admin: ReturnType<typeof postgres> | null = null;
let client: DbClient | null = null;

beforeAll(async () => {
  if (!realDatabase) return;
  shared = await acquireSharedTestDatabase("session-updates-in-place");
  if (!shared) throw new Error("Real PostgreSQL is required for the session update test");
  admin = postgres(shared.adminUrl, { max: 1 });
  client = createDb(shared.appUrl);
}, 600_000);

afterAll(async () => {
  await client?.close();
  await admin?.end();
  await shared?.release();
}, 180_000);

// What a turn changes on the session row from its start to its end.
const changedWhileWorking = [
  "active_turn_id",
  "activity_xid",
  "last_input_tokens",
  "status",
  "updated_at",
];

describe.skipIf(!realDatabase)("updates of a session row while it works", () => {
  test("change no column that an index contains", async () => {
    const rows = await admin!<{ index: string; column: string }[]>`
      select dependency.objid::regclass::text as index, attribute.attname as column
      from pg_depend dependency
      join pg_index index on index.indexrelid = dependency.objid
      join pg_attribute attribute on attribute.attrelid = dependency.refobjid
        and attribute.attnum = dependency.refobjsubid
      where dependency.classid = 'pg_class'::regclass
        and dependency.refclassid = 'pg_class'::regclass
        and dependency.refobjid = 'sessions'::regclass
        and index.indrelid = dependency.refobjid
        and attribute.attname = any(${[...changedWhileWorking, "workspace_id"]})
      order by 1, 2`;
    // The key every other index starts with proves the query finds columns.
    expect(rows.some((row) => row.column === "workspace_id")).toBe(true);
    expect(rows.filter((row) => row.column !== "workspace_id")).toEqual([]);
  });

  test("stay on the row's own page", async () => {
    const access = await bootstrapWorkspace(client!.db, {
      accountExternalSource: "test",
      accountExternalId: crypto.randomUUID(),
      accountName: "In place",
      workspaceExternalSource: "test",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "In place",
      subjectId: "test:in-place",
    });
    const grant = access.workspaceGrants[0]!;
    const session = await createSession(client!.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId!,
      initialMessage: "in place",
      resources: [],
      tools: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const [counts] = await withWorkspaceSessionActivityRls(
      client!.db,
      grant.workspaceId!,
      async (tx) => {
        await tx.execute(sql`
          update sessions set last_input_tokens = 1234, updated_at = clock_timestamp()
          where id = ${session.id} and workspace_id = ${grant.workspaceId!}`);
        return await tx.execute<{ updated: number; inPlace: number }>(sql`
          select pg_stat_get_xact_tuples_updated('sessions'::regclass)::int as updated,
            pg_stat_get_xact_tuples_hot_updated('sessions'::regclass)::int as "inPlace"`);
      },
    );
    expect(counts).toEqual({ updated: 1, inPlace: 1 });
  });

  test("find room on pages that are written from now on", async () => {
    const [table] = await admin!<{ options: string[] | null }[]>`
      select reloptions as options from pg_class where oid = 'sessions'::regclass`;
    expect(table!.options).toContain("fillfactor=75");
  });
});
