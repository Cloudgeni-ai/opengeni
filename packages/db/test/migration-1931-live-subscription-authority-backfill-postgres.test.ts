// Migration 1931 gives a turn that can still run, but was accepted before v2
// subscription authority existed, the empty authority value before the check
// exists, so 1932 can validate it. It runs as the production migration owner
// (NOSUPERUSER NOBYPASSRLS), for whom FORCE ROW LEVEL SECURITY hides every row
// outside an owner window, so a backfill outside one would fill nothing and
// 1932's validation would then refuse the row.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { createDb, createSession, initializeSessionStartAtomically } from "../src/index";
import { migrate } from "../src/migrate";

const migration = "1931_session_turn_live_subscription_authority.sql";
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let owned: OwnerMigratedTestDatabase | null = null;
let client: ReturnType<typeof createDb> | null = null;
let prefix: string | null = null;
const turns: Record<string, string> = {};

/** One session with its initial turn, left in `status` with a NULL
 * subscription authority, as an install accepted it before v2 authority. */
async function turnWithoutAuthority(label: string, status: string) {
  const admin = owned!.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${label}) returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, ${label}) returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const ids = { accountId: account!.id, workspaceId: workspace!.id };
  const session = await createSession(client!.db, {
    ...ids,
    initialMessage: label,
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const started = await initializeSessionStartAtomically(client!.db, {
    ...ids,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
  });
  if (!started.turn) throw new Error("fixture session has no initial turn");
  // Triggers off (replica role): the immutability trigger refuses this
  // rewrite to anyone but the table owner.
  await admin.begin(async (sql) => {
    await sql`set local session_replication_role = replica`;
    await sql`update session_turns set subscription_authority = null, status = ${status},
      finished_at = case when ${status} in ('completed', 'failed', 'cancelled')
        then now() else finished_at end
      where id = ${started.turn!.id}`;
  });
  return started.turn.id;
}

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("live-subscription-authority-backfill");
  if (!owned) throw new Error("Real PostgreSQL is required for the 1931 backfill");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-before-live-subscription-authority-"));
  const source = join(import.meta.dir, "../drizzle");
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < migration) {
      await copyFile(join(source, name), join(prefix, name));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: prefix });
  client = createDb(owned.adminUrl);

  for (const status of ["queued", "running", "recovering", "completed", "cancelled"]) {
    turns[status] = await turnWithoutAuthority(`before-1931-${status}`, status);
  }
  await migrate(owned.ownerUrl);
}, 900_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await owned?.release();
  if (prefix) await rm(prefix, { recursive: true, force: true });
}, 180_000);

describe.skipIf(!realDatabase)("1931 backfill of live turns without subscription authority", () => {
  test("fills exactly the turns that can still run, and the check validates", async () => {
    const rows = await owned!.admin<{ id: string; authority: unknown }[]>`
      select id, subscription_authority as authority from session_turns
      where id in ${owned!.admin(Object.values(turns))}`;
    const authority = Object.fromEntries(
      Object.entries(turns).map(([status, id]) => [
        status,
        rows.find((row) => row.id === id)?.authority,
      ]),
    );
    const empty = { version: 2, personal: [] };
    expect(authority).toEqual({
      queued: empty,
      running: empty,
      recovering: empty,
      completed: null,
      cancelled: null,
    });
    const [constraint] = await owned!.admin<{ validated: boolean }[]>`
      select convalidated as validated from pg_constraint
      where conname = 'session_turns_live_subscription_authority_check'`;
    expect(constraint?.validated).toBe(true);
  }, 60_000);

  test("restores FORCE ROW LEVEL SECURITY and the tenancy fence", async () => {
    const [table] = await owned!.admin<{ forced: boolean }[]>`
      select relforcerowsecurity as forced from pg_class
      where relname = 'session_turns' and relnamespace = 'public'::regnamespace`;
    expect(table?.forced).toBe(true);
    const [fence] = await owned!.admin<{ enabled: string }[]>`
      select tgenabled as enabled from pg_trigger
      where tgrelid = 'public.session_turns'::regclass
        and tgname = 'session_tenancy_workspace_fence'`;
    expect(fence?.enabled).toBe("O");
  }, 60_000);
});
