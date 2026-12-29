import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  recordTestRoleOwner,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import postgres from "postgres";
import { bootstrapWorkspace, createDb, type DbClient } from "../src";
import {
  compactAutomationRunCounters,
  readAutomationRunCounts,
} from "../src/automation-run-metrics";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";
import { updateScheduledTaskRun } from "./helpers/scheduled-task-rows";

const SCHEMA = "review_data";
const MIXED_SCHEMA = "ReviewData";
const runtimeRole = `migration_1875_${crypto.randomUUID().replaceAll("-", "")}`;
const migrationOptions = { applicationDatabaseRoles: [runtimeRole] };
const source = join(import.meta.dir, "../drizzle");
let owned: OwnerMigratedTestDatabase | null;
let prefix: string | undefined;
let client: DbClient | undefined;
let admin: postgres.Sql | undefined;
let runtime: postgres.Sql | undefined;
let mixed: OwnerMigratedTestDatabase | null;
let mixedOwner: postgres.Sql | undefined;

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("rolling-runtime-repairs");
  if (!owned) return;
  await provisionRoles(owned.adminUrl, {
    targetSchema: SCHEMA,
    appRole: runtimeRole,
    appPassword: owned.appPassword,
  });
  await recordTestRoleOwner(owned.admin, runtimeRole);
  await owned.admin`CREATE SCHEMA ${owned.admin(SCHEMA)} AUTHORIZATION ${owned.admin(owned.ownerRole)}`;
  await owned.admin`ALTER EXTENSION vector SET SCHEMA ${owned.admin(SCHEMA)}`;
  prefix = await mkdtemp(join(tmpdir(), "opengeni-runtime-repairs-"));
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < "1745_") {
      await symlink(join(source, name), join(prefix, name));
    }
  }
  await migrate(owned.ownerUrl, SCHEMA, { ...migrationOptions, migrationsDirectory: prefix });
  // Provision the old release, then upgrade without rerunning provisioning.
  // Runtime roles have no default grants on tables created by the upgrade.
  await provisionRoles(owned.adminUrl, {
    targetSchema: SCHEMA,
    appRole: runtimeRole,
    appPassword: owned.appPassword,
  });
  await migrate(owned.ownerUrl, SCHEMA, migrationOptions);
  admin = postgres(owned.adminUrl, { max: 1, connection: { search_path: SCHEMA } });
  const url = new URL(owned.adminUrl);
  url.username = runtimeRole;
  url.password = owned.appPassword;
  runtime = postgres(url.toString(), { max: 1, connection: { search_path: SCHEMA } });
  client = createDb(url.toString(), { max: 1, searchPath: SCHEMA });
}, 300_000);

afterAll(async () => {
  await client?.close();
  await runtime?.end();
  await admin?.end();
  await owned?.release();
  await mixedOwner?.end();
  await mixed?.release();
  if (owned) {
    const url = new URL(owned.adminUrl);
    url.pathname = "/postgres";
    const cluster = postgres(url.toString(), { max: 1 });
    try {
      await cluster`drop role if exists ${cluster(runtimeRole)}`;
    } finally {
      await cluster.end();
    }
  }
  if (prefix) await rm(prefix, { recursive: true, force: true });
}, 180_000);

test("a provisioned custom runtime role can settle a run and fold its counter after a migration-only upgrade", async () => {
  if (!owned) return;
  const access = await bootstrapWorkspace(client!.db, {
    accountExternalSource: "rolling-runtime-repairs",
    accountExternalId: "fixture",
    accountName: "Fixture",
    workspaceExternalSource: "rolling-runtime-repairs",
    workspaceExternalId: "fixture",
    workspaceName: "Fixture",
    subjectId: "user:fixture",
  });
  const accountId = access.defaultAccountId!;
  const workspaceId = access.defaultWorkspaceId!;
  const runId = crypto.randomUUID();
  const taskId = crypto.randomUUID();
  await admin!.begin(async (tx) => {
    // Load the queued-run fixture, then use the real runtime role and live
    // triggers for settlement below.
    await tx`SET LOCAL session_replication_role = replica`;
    await tx`INSERT INTO scheduled_tasks (id, account_id, workspace_id, name, schedule,
        temporal_schedule_id, agent_config, execution_digest, action, overlap_policy)
      VALUES (${taskId}, ${accountId}, ${workspaceId}, 'counter test', '{"type":"manual"}',
        ${taskId}, '{}', ${"0".repeat(64)}, '{"kind":"knowledge_source_sync"}', 'skip')`;
    await tx`INSERT INTO scheduled_task_runs (id, account_id, workspace_id, task_id, trigger_type, action_kind)
      VALUES (${runId}, ${accountId}, ${workspaceId}, ${taskId}, 'manual', 'knowledge_source_sync')`;
  });
  const updated = await updateScheduledTaskRun(client!.db, workspaceId, runId, {
    status: "succeeded",
    completedAt: new Date(),
  });
  expect(updated.status).toBe("succeeded");
  const count = [{ trigger_kind: "manual", outcome: "ok", runs: "1" }];
  expect([...(await readAutomationRunCounts(client!.db))]).toEqual(count);
  await compactAutomationRunCounters(client!.db);
  expect([...(await readAutomationRunCounts(client!.db))]).toEqual(count);
  const [pending] =
    await runtime!`select count(*)::int as count from automation_run_outcome_events`;
  expect(pending?.count).toBe(0);
}, 60_000);

test("owner routines resolve relations in a mixed-case schema after the rolling upgrade", async () => {
  mixed = await acquireOwnerMigratedTestDatabase("mixed-case-owner-path-repair");
  if (!mixed) return;
  // The current squashed baseline only accepts lowercase schemas. Exercise
  // the exact shipped routine definitions independently of that installer:
  // for this catalog fixture, only the routine inputs and schema matter.
  await mixed.admin`CREATE SCHEMA ${mixed.admin(MIXED_SCHEMA)} AUTHORIZATION ${mixed.admin(mixed.ownerRole)}`;
  mixedOwner = postgres(mixed.ownerUrl, {
    max: 1,
    connection: { search_path: `"${MIXED_SCHEMA}"` },
  });
  await mixedOwner.unsafe(`
    create schema opengeni_private;
    create table session_turns (status text not null);
    insert into session_turns values ('queued'), ('running');
    create function opengeni_private.maintenance_claim_open(text) returns uuid
      language sql as 'select null::uuid';
    create function opengeni_private.count_session_recovery_backlog() returns table(state text, count bigint)
      language sql security definer as 'select null::text, 0::bigint where false';
  `);
  for (const file of [
    "1852_owner_rls_maintenance_definers.sql",
    "1870_archive_candidates_follow_goal_and_wake_rules.sql",
  ]) {
    await mixedOwner.unsafe(await Bun.file(join(source, file)).text());
  }
  const repair = await Bun.file(join(source, "1876_repair_owner_routine_schema_paths.sql")).text();
  await mixedOwner`grant usage on schema opengeni_private to ${mixedOwner(runtimeRole)}`;
  await mixedOwner`revoke all on function opengeni_private.count_queued_turns() from public`;
  await mixedOwner`grant execute on function opengeni_private.count_queued_turns() to ${mixedOwner(runtimeRole)}`;
  await mixedOwner.unsafe(repair);
  await mixedOwner.unsafe(repair);
  await mixed.admin.begin(async (tx) => {
    await tx`set local role ${tx(runtimeRole)}`;
    const [queued] = await tx`select opengeni_private.count_queued_turns()::int as count`;
    expect(queued?.count).toBe(1);
  });
  const [collection] = await mixedOwner`
    select prosrc from pg_proc
    where oid = 'opengeni_private.session_content_garbage_candidates_v1(integer)'::regprocedure`;
  expect(collection?.prosrc).toContain("collection.data_schema = 'ReviewData'");
  const remaining = await mixedOwner`
    select p.oid::regprocedure::text as routine
    from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    cross join lateral unnest(p.proconfig) as setting
    where n.nspname = 'opengeni_private' and p.prosecdef
      and setting like 'search_path=%'
      and strpos(setting, quote_ident(quote_ident(${MIXED_SCHEMA}))) > 0
    order by routine`;
  expect([...remaining]).toEqual([]);
}, 60_000);
