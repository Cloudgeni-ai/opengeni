/**
 * Migrations 2065-2070: session_attempt_tool_catalogs.entry_set_digest. The
 * owner fills the stored catalogs in batches despite FORCE RLS (through the
 * catalogs' restrictive session visibility policy), the trigger derives the
 * key on every later write, and the fill's policies and helper index are gone
 * afterwards.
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
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  initializeSessionStartAtomically,
  type DbClient,
} from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { dropAgentTaskStandIns, standInAgentTasks } from "./fixtures/before-agent-tasks";

// The first file of the change: the database stops before the column exists.
const firstMigration = "2065_session_attempt_tool_catalogs_entry_set_digest.sql";
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let prefix: string | null = null;

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("tool-catalog-entry-sets");
  if (!owned) throw new Error("Real PostgreSQL is required for the tool catalog entry set fill");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-before-tool-catalog-entry-sets-"));
  const source = join(import.meta.dir, "../drizzle");
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < firstMigration) {
      await copyFile(join(source, name), join(prefix, name));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: prefix });
  // Today's session code counts only visible background commands, which
  // 2075's purpose column marks.
  await owned.admin`alter table session_background_commands add column if not exists purpose text`;
  // Today's claim asks whether an automation run interrupts the chat, which
  // 2184's columns record. No fixture has a run.
  await owned.admin`alter table scheduled_tasks
    add column if not exists steers_any_turn boolean not null default false`;
  await owned.admin`alter table scheduled_tasks add column if not exists limited_credential boolean`;
  await owned.admin`alter table session_realtime_modes add column if not exists limited_credential boolean`;
  await owned.admin`alter table scheduled_task_runs add column if not exists steer_outcome text`;
  // It also stores history rows, whose image_note 2208 adds.
  await owned.admin`alter table session_history_items add column if not exists image_note text`;
  // And item_file_id, which 2303 adds.
  await owned.admin`alter table session_history_items add column item_file_id uuid`;
  // And its attempts, whose provider_refusal 2278 adds.
  await owned.admin`alter table session_turn_attempts
    add column if not exists provider_refusal jsonb`;
  await standInAgentTasks(owned.admin);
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

const digest = (seed: string) => new Bun.CryptoHasher("sha256").update(seed).digest("hex");

describe.skipIf(!realDatabase)("2065-2070 tool catalog entry sets", () => {
  test("fills every stored catalog's key in batches despite FORCE RLS, then derives it on every write", async () => {
    const admin = owned!.admin;
    const db = client!.db;
    const access = await bootstrapWorkspace(db, {
      accountExternalSource: "tool-catalog-entry-sets-test",
      accountExternalId: crypto.randomUUID(),
      accountName: "Tool catalog entry sets",
      workspaceExternalSource: "tool-catalog-entry-sets-test",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "Tool catalog entry sets",
      subjectId: "user:tool-catalog-entry-sets",
    });
    const accountId = access.defaultAccountId!;
    const workspaceId = access.defaultWorkspaceId!;
    const session = await createSession(db, {
      accountId,
      workspaceId,
      initialMessage: "initial",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium" as const,
      latencyMode: "standard" as const,
      sandboxBackend: "none",
    });
    const started = await initializeSessionStartAtomically(db, {
      accountId,
      workspaceId,
      sessionId: session.id,
      reasoningEffortFallback: "low",
      createdEventPayload: {},
    });
    if (!started.turn) throw new Error("initial turn was not created");
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(db, workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.reason}`);

    // 1100 stored catalogs, more than one batch of 2068: most share one entry
    // list, some another, and one is the legacy inline form (no references).
    const shared = [digest("a"), digest("b"), digest("c")];
    const other = [digest("a"), digest("d")];
    await admin.begin(async (tx) => {
      // Fixture rows written as stored before 2065: skip the attempt
      // lifecycle triggers.
      await tx`set local session_replication_role = replica`;
      await tx`
        insert into session_turn_attempts
        select (jsonb_populate_record(null::session_turn_attempts, to_jsonb(attempt)
          || jsonb_build_object('id', gen_random_uuid(), 'state', 'closed',
            'outcome', 'superseded', 'closed_at', now(),
            'temporal_activity_id', attempt.temporal_activity_id || '-copy-' || copy))).*
        from session_turn_attempts attempt, generate_series(1, 1099) copy
        where attempt.id = ${attemptId}`;
      await tx`
        insert into session_attempt_tool_catalogs (
          attempt_id, account_id, workspace_id, session_id, turn_id, execution_generation,
          catalog_version, generation, digest, catalog, content_refs, created_at
        )
        select attempt.id, attempt.account_id, attempt.workspace_id, attempt.session_id,
          attempt.turn_id, attempt.execution_generation, 1, 1, md5(attempt.id::text) || md5(attempt.id::text),
          jsonb_build_object('version', 1, 'accountId', attempt.account_id,
            'workspaceId', attempt.workspace_id, 'sessionId', attempt.session_id,
            'turnId', attempt.turn_id, 'attemptId', attempt.id,
            'executionGeneration', attempt.execution_generation, 'generation', 1,
            'createdAt', now(), 'digest', md5(attempt.id::text) || md5(attempt.id::text),
            'entries', '[]'::jsonb),
          CASE
            WHEN attempt.id = ${attemptId} THEN NULL
            WHEN row_number() OVER (ORDER BY attempt.id) % 20 = 0
              THEN jsonb_build_object('v', 1, 'entries', ${tx.json(other)}::jsonb)
            ELSE jsonb_build_object('v', 1, 'entries', ${tx.json(shared)}::jsonb)
          END,
          now()
        from session_turn_attempts attempt
        where attempt.session_id = ${session.id}`;
    });

    await dropAgentTaskStandIns(owned!.admin);
    await owned!.admin`alter table session_history_items drop column item_file_id`;
    await migrate(owned!.ownerUrl);

    const rows = await admin<
      { attempt_id: string; key: string | null; derived: string | null; legacy: boolean }[]
    >`
      select attempt_id, encode(entry_set_digest, 'hex') as key,
        encode(sha256(convert_to((content_refs -> 'entries')::text, 'UTF8')), 'hex') as derived,
        content_refs is null as legacy
      from session_attempt_tool_catalogs where session_id = ${session.id}`;
    expect(rows).toHaveLength(1100);
    for (const row of rows) expect(row.key).toBe(row.derived);
    expect(rows.filter((row) => row.legacy)).toEqual([
      { attempt_id: attemptId, key: null, derived: null, legacy: true },
    ]);
    expect(new Set(rows.filter((row) => !row.legacy).map((row) => row.key)).size).toBe(2);

    const [state] = await admin<
      { forced: boolean; helper: boolean; catalog_policy: boolean; session_policy: boolean }[]
    >`
      select c.relforcerowsecurity as forced,
        to_regclass('public.session_attempt_tool_catalogs_entry_set_backfill_idx') is not null
          as helper,
        exists(select 1 from pg_policy p where p.polrelid = c.oid
          and p.polname = 'session_attempt_tool_catalogs_entry_set_backfill') as catalog_policy,
        exists(select 1 from pg_policy p where p.polrelid = 'public.sessions'::regclass
          and p.polname = 'sessions_tool_catalog_entry_set_backfill_read') as session_policy
      from pg_class c where c.oid = 'public.session_attempt_tool_catalogs'::regclass`;
    expect(state).toEqual({
      forced: true,
      helper: false,
      catalog_policy: false,
      session_policy: false,
    });

    // Every later write derives the key; a direct write cannot diverge.
    const target = rows.find((row) => !row.legacy)!.attempt_id;
    await admin.begin(async (tx) => {
      await tx`
        select set_config('opengeni.account_id', ${accountId}, true),
          set_config('opengeni.workspace_id', ${workspaceId}, true)`;
      await tx`update session_attempt_tool_catalogs set entry_set_digest = '\\x00'::bytea
        where attempt_id = ${target}`;
      await tx`update session_attempt_tool_catalogs
        set content_refs = jsonb_build_object('v', 1, 'entries', ${tx.json(other)}::jsonb)
        where attempt_id = ${attemptId}`;
    });
    const after = await admin<{ attempt_id: string; key: string | null; derived: string }[]>`
      select attempt_id, encode(entry_set_digest, 'hex') as key,
        encode(sha256(convert_to((content_refs -> 'entries')::text, 'UTF8')), 'hex') as derived
      from session_attempt_tool_catalogs where attempt_id in (${target}, ${attemptId})`;
    expect(after).toHaveLength(2);
    for (const row of after) expect(row.key).toBe(row.derived);
  }, 300_000);
});
