import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ScheduledTask } from "@opengeni/contracts";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import {
  bootstrapWorkspace,
  createDb,
  createScheduledTask,
  getScheduledTask,
  type DbClient,
} from "../src/index";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// Contract: `steers_any_turn` is a preference beside `overlap_policy`, not a
// task's execution. Adding or changing it leaves every stored digest and
// authority revision alone, and a release that doesn't know the column keeps
// writing and reading the same rows as plain `steer`.

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const SHIPPED = join(dirname(fileURLToPath(import.meta.url)), "../drizzle");
const ROUTINES = [
  "fence_scheduled_task_personal_resource_execution_update",
  "scheduled_task_execution_digest",
  "scheduled_task_execution_state",
  "set_scheduled_task_execution_digest",
];

setDefaultTimeout(180_000);

let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let directory: string | null = null;
let ours = "";
let before = new Map<string, string>();
let beforeTask: Record<string, unknown> | undefined;
let old: { accountId: string; workspaceId: string; subjectId: string; taskId: string };

async function definitions(): Promise<Map<string, string>> {
  const rows = await owned!.admin<{ name: string; definition: string }[]>`
    select p.proname as name, pg_catalog.pg_get_functiondef(p.oid) as definition
    from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = any(${ROUTINES}::text[]) order by 1`;
  return new Map(rows.map((row) => [row.name, row.definition]));
}

async function execution() {
  const [row] = await owned!.admin<Record<string, unknown>[]>`
    select execution_digest as stored, scheduled_task_execution_digest(t) as computed,
      scheduled_task_execution_state(t) as state, authority_revision as revision
    from scheduled_tasks t where t.id = ${old.taskId}::uuid`;
  return row!;
}

beforeAll(async () => {
  owned = await acquireOwnerMigratedTestDatabase("migration-2184-interrupt-chat");
  if (!owned) {
    if (requireRealDatabase) throw new Error("PostgreSQL fixture is unavailable");
    return;
  }
  directory = await mkdtemp(join(tmpdir(), "og-migration-2184-"));
  const files = (await readdir(SHIPPED)).filter((file) => file.endsWith(".sql")).sort();
  ours = files.find((file) => file.endsWith("_automation_runs_interrupt_chat.sql")) ?? "";
  if (!ours) throw new Error("the migration is missing");
  const position = files.indexOf(ours);
  for (const file of files.slice(0, position))
    await symlink(join(SHIPPED, file), join(directory, file));
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: directory });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  before = await definitions();
  // A task the previous release stored: it names only the columns it knows.
  const suffix = crypto.randomUUID();
  const [account] = await owned.admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Before') returning id`;
  const [workspace] = await owned.admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Before') returning id`;
  const [task] = await owned.admin<{ id: string }[]>`
    insert into scheduled_tasks (account_id, workspace_id, name, status, schedule,
      temporal_schedule_id, run_mode, overlap_policy, agent_config, metadata)
    values (${account!.id}, ${workspace!.id}, 'Schedule', 'paused', '{"type":"manual"}'::jsonb,
      ${suffix}, 'reusable_session', 'steer',
      '{"prompt":"Check","resources":[],"tools":[],"metadata":{}}'::jsonb, '{}'::jsonb)
    returning id`;
  old = {
    accountId: account!.id,
    workspaceId: workspace!.id,
    subjectId: `subject-${suffix}`,
    taskId: task!.id,
  };
  beforeTask = await execution();
  for (const file of files.slice(position))
    await symlink(join(SHIPPED, file), join(directory, file));
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: directory });
  await provisionRoles(owned.adminUrl, { appPassword: owned.appPassword, rlsStrategy: "force" });
  const appUrl = new URL(owned.ownerUrl);
  appUrl.username = "opengeni_app";
  appUrl.password = owned.appPassword;
  client = createDb(appUrl.toString(), { max: 4, rlsStrategy: "force" });
}, 900_000);

afterAll(async () => {
  await client?.close();
  await owned?.release();
  if (directory) await rm(directory, { recursive: true, force: true });
}, 60_000);

test("each exclusion list gains the column and keeps the rest, and rerunning changes nothing", async () => {
  if (!owned) return;
  const after = await definitions();
  expect([...after.keys()]).toEqual(ROUTINES);
  for (const routine of ROUTINES) {
    expect(before.get(routine)).not.toContain("'steers_any_turn'");
    expect(after.get(routine)).toContain("'steers_any_turn'");
    // 2309 adds its own column after it.
    expect(
      after
        .get(routine)!
        .replaceAll(", 'limited_credential'", "")
        .replaceAll(", 'steers_any_turn'", ""),
    ).toBe(before.get(routine)!);
  }
  await owned.admin.unsafe(await readFile(join(SHIPPED, ours), "utf8"));
  expect(await definitions()).toEqual(after);
});

test("a stored task keeps its digest, and turning the option on or off doesn't change it", async () => {
  if (!owned || !client) return;
  expect(await execution()).toEqual(beforeTask!);
  expect(
    (await getScheduledTask(client.db, old.workspaceId, old.taskId))?.steersAnyTurn,
  ).toBeUndefined();
  for (const value of [true, false]) {
    await owned.admin`update scheduled_tasks set steers_any_turn = ${value}
      where id = ${old.taskId}::uuid`;
    expect(await execution()).toEqual(beforeTask!);
  }
});

test("a release without the option reads such a task as plain steer, and the flag it leaves behind counts only with steer", async () => {
  if (!owned || !client) return;
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "migration-2184",
    accountExternalId: suffix,
    accountName: "Migration 2184",
    workspaceExternalSource: "migration-2184",
    workspaceExternalId: suffix,
    workspaceName: "Migration 2184",
    subjectId: `subject-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const task = await createScheduledTask(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId!,
    name: "Schedule",
    status: "paused",
    visibility: "workspace_shared",
    schedule: { type: "manual" },
    temporalScheduleId: suffix,
    runMode: "reusable_session",
    overlapPolicy: "steer",
    steersAnyTurn: true,
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    agentConfig: { prompt: "Check", resources: [], tools: [], metadata: {} },
    metadata: {},
  });
  expect(task.steersAnyTurn).toBe(true);
  // The previous release's reader: the same shape without the new field, which
  // also reads the accepted execution a new worker stored for a run.
  const previous = ScheduledTask.omit({ steersAnyTurn: true });
  const read = previous.parse(JSON.parse(JSON.stringify(task)));
  expect(read.overlapPolicy).toBe("steer");
  expect(read).not.toHaveProperty("steersAnyTurn");
  // Its edit names only the columns it knows.
  await owned.admin`update scheduled_tasks
    set agent_config = agent_config || '{"prompt":"Check again"}'::jsonb, overlap_policy = 'skip'
    where id = ${task.id}::uuid`;
  const edited = await getScheduledTask(client.db, grant.workspaceId!, task.id);
  expect(edited?.overlapPolicy).toBe("skip");
  expect(edited?.steersAnyTurn ?? false).toBe(false);
});
