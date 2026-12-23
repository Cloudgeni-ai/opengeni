/**
 * Migration 2113: the contract step of 1878. sessions.last_sequence and its
 * guard triggers go; the event cursor keeps every session's sequence and
 * activity unchanged; insights_audience_sessions keeps every other column and
 * its grants; activity list hints move to the cursor; and an event append no
 * longer writes the sessions row.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  appendSessionEvents,
  bootstrapWorkspace,
  createDb,
  createSession,
  getSession,
  type DbClient,
} from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

const migration = "2113_sessions_drop_event_sequence_projection.sql";
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let prefix: string | null = null;

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("sessions-drop-event-sequence-projection");
  if (!owned) throw new Error("Real PostgreSQL is required for migration 2113");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-before-2113-"));
  const source = join(import.meta.dir, "../drizzle");
  // Every other migration first, later numbers too: that is the schema a running
  // deployment has. A new database applies the files in number order instead.
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name !== migration) {
      await copyFile(join(source, name), join(prefix, name));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: prefix });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 2 });
}, 600_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (prefix) await rm(prefix, { recursive: true, force: true });
}, 180_000);

describe.skipIf(!realDatabase)("2113 sessions drop event sequence projection", () => {
  test("drops the projection and keeps every session's sequence, activity and the insights view", async () => {
    const admin = owned!.admin;
    const db = client!.db;
    const access = await bootstrapWorkspace(db, {
      accountExternalSource: "migration-2113-test",
      accountExternalId: crypto.randomUUID(),
      accountName: "Migration 2113",
      workspaceExternalSource: "migration-2113-test",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "Migration 2113",
      subjectId: "user:migration-2113",
    });
    const accountId = access.defaultAccountId!;
    const workspaceId = access.defaultWorkspaceId!;
    const sessions = await Promise.all(
      ["first", "second"].map((initialMessage) =>
        createSession(db, {
          accountId,
          workspaceId,
          initialMessage,
          resources: [],
          metadata: {},
          model: "scripted-model",
          reasoningEffort: "medium" as const,
          latencyMode: "standard" as const,
          sandboxBackend: "none",
        }),
      ),
    );
    await appendSessionEvents(db, workspaceId, sessions[0]!.id, [
      { type: "agent.message.completed", payload: { text: "semantic" } },
      { type: "agent.message.delta", payload: { text: "raw" } },
    ]);
    await appendSessionEvents(db, workspaceId, sessions[1]!.id, [
      { type: "session.title_set", payload: { title: "Before" } },
    ]);

    const cursors = async () =>
      await admin<
        Array<{ session_id: string; last_sequence: number; activity_at: Date; max: number }>
      >`
        select c.session_id, c.last_sequence, c.activity_at,
          (select max(sequence) from session_events e where e.session_id = c.session_id) as max
        from session_event_cursors c
        where c.workspace_id = ${workspaceId}
        order by c.session_id`;
    const viewShape = async () => {
      // Effective grants: an explicit owner-only ACL and the default are equal.
      const [row] = await admin<
        Array<{ columns: string[]; acl: string[]; options: string[] | null }>
      >`
        select c.reloptions as options,
          (select array_agg(a.attname::text order by a.attnum) from pg_attribute a
            where a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped) as columns,
          (select coalesce(array_agg(entry order by entry), '{}')
            from (select pg_get_userbyid(acl.grantee) || ':' || acl.privilege_type
                || ':' || acl.is_grantable as entry
              from aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) acl) entries) as acl
        from pg_class c
        where c.oid = 'insights_audience_sessions'::regclass`;
      return row!;
    };
    // A deployment may have given another role the view; the rebuild keeps it.
    await admin`grant select on insights_audience_sessions to pg_monitor with grant option`;
    const before = await cursors();
    const viewBefore = await viewShape();
    expect(viewBefore.acl).toContain("pg_monitor:SELECT:true");
    expect(viewBefore.options).toContain("security_barrier=true");
    expect(viewBefore.columns).toContain("last_sequence");
    for (const cursor of before) expect(cursor.last_sequence).toBe(cursor.max);

    await migrate(owned!.ownerUrl);

    expect(await cursors()).toEqual(before);
    const viewAfter = await viewShape();
    expect(viewAfter.columns).toEqual(
      viewBefore.columns.filter((column) => column !== "last_sequence"),
    );
    expect(viewAfter.acl).toEqual(viewBefore.acl);
    expect(viewAfter.options).toEqual(viewBefore.options);
    const [catalog] = await admin<
      Array<{ column: number; triggers: number; functions: number; cursorHint: number }>
    >`
      select
        (select count(*)::int from pg_attribute
          where attrelid = 'sessions'::regclass and attname = 'last_sequence'
            and not attisdropped) as column,
        (select count(*)::int from pg_trigger
          where tgname in ('sessions_event_projection_cursor_guard',
            'sessions_prevent_event_projection_regression')) as triggers,
        (select count(*)::int from pg_proc
          where proname in ('assert_session_event_projection_not_ahead',
            'prevent_session_event_projection_regression')) as functions,
        (select count(*)::int from pg_trigger
          where tgrelid = 'session_event_cursors'::regclass
            and tgname = 'session_event_cursors_list_activity_update') as "cursorHint"`;
    expect(catalog).toEqual({ column: 0, triggers: 0, functions: 0, cursorHint: 1 });

    // Every remaining routine still compiles against the narrower row: an
    // append, a read and a write that bumps activity work as before.
    const [rowVersion] = await admin<Array<{ xmin: string }>>`
      select xmin::text from sessions where id = ${sessions[1]!.id}`;
    await appendSessionEvents(db, workspaceId, sessions[1]!.id, [
      { type: "agent.message.completed", payload: { text: "after" } },
    ]);
    const [rowVersionAfter] = await admin<Array<{ xmin: string }>>`
      select xmin::text from sessions where id = ${sessions[1]!.id}`;
    expect(rowVersionAfter!.xmin).toBe(rowVersion!.xmin);
    const read = await getSession(db, workspaceId, sessions[1]!.id);
    expect(read?.lastSequence).toBe(before.find((c) => c.session_id === sessions[1]!.id)!.max + 1);
  }, 300_000);
});
