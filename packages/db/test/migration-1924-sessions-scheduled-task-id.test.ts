import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { bootstrapWorkspace, createDb, type DbClient } from "../src";
import { migrate } from "../src/migrate";
import { provisionRoles } from "../src/provision-roles";

// The first file of the change: the database stops before the column exists.
const firstMigration = "1924_sessions_scheduled_task_id.sql";
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let owned: OwnerMigratedTestDatabase | null = null;
let client: DbClient | null = null;
let prefix: string | null = null;

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("scheduled-task-id");
  if (!owned) throw new Error("Real PostgreSQL is required for the scheduled task id fill");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-before-scheduled-task-id-"));
  const source = join(import.meta.dir, "../drizzle");
  for (const name of await readdir(source)) {
    if (name.endsWith(".sql") && name < firstMigration) {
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

describe.skipIf(!realDatabase)("1924-1929 sessions.scheduled_task_id", () => {
  test("fills the scheduler's runs in batches despite FORCE RLS, then derives the column on every write", async () => {
    const admin = owned!.admin;
    const access = await bootstrapWorkspace(client!.db, {
      accountExternalSource: "scheduled-task-id-test",
      accountExternalId: crypto.randomUUID(),
      accountName: "Scheduled task id",
      workspaceExternalSource: "scheduled-task-id-test",
      workspaceExternalId: crypto.randomUUID(),
      workspaceName: "Scheduled task id",
      subjectId: "user:scheduled-task-id",
    });
    const accountId = access.defaultAccountId!;
    const workspaceId = access.defaultWorkspaceId!;
    // Raw SQL: the schema describes head, and this database stops before 1924.
    const scheduler = (taskId: unknown) => ({
      kind: "service",
      subjectId: "scheduler",
      context: { scheduledTaskId: taskId },
    });
    const insertSession = async (
      metadata: Record<string, unknown>,
      creator: { kind: string; subjectId: string; context: Record<string, unknown> } = {
        kind: "service",
        subjectId: "unattributed-legacy",
        context: {},
      },
    ) =>
      await admin.begin(async (tx) => {
        await tx`
          select set_config('opengeni.account_id', ${accountId}, true),
            set_config('opengeni.workspace_id', ${workspaceId}, true),
            set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
        const [row] = await tx<{ id: string }[]>`
          insert into sessions (
            account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode,
            sandbox_backend, sandbox_group_id, tool_policy, metadata,
            created_by_kind, created_by_subject_id, created_by_context
          ) values (
            ${accountId}, ${workspaceId}, 'run', 'test-model', 'medium', 'standard', 'none',
            gen_random_uuid(),
            jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null),
            ${tx.json(metadata as never)},
            ${creator.kind}, ${creator.subjectId}, ${tx.json(creator.context as never)}
          )
          returning id`;
        return row!.id;
      });
    const taskId = crypto.randomUUID();
    const run = await insertSession(
      { scheduledTaskId: taskId, scheduledTaskRunId: "r1" },
      scheduler(taskId),
    );
    const emptyKey = await insertSession({ scheduledTaskId: "" }, scheduler(taskId));
    const numberKey = await insertSession({ scheduledTaskId: 7 }, scheduler(7));
    // Anyone can name an automation in metadata; only the scheduler's chats are runs.
    const forged = await insertSession(
      { scheduledTaskId: taskId },
      { kind: "subject", subjectId: "user:forger", context: { scheduledTaskId: taskId } },
    );
    const legacy = await insertSession({ scheduledTaskId: taskId });
    const otherTask = await insertSession(
      { scheduledTaskId: taskId },
      scheduler(crypto.randomUUID()),
    );
    const chat = await insertSession({ model: "test-model" });
    // More runs than one batch of 1926, so the fill loops.
    const bulkTask = crypto.randomUUID();
    await admin.begin(async (tx) => {
      await tx`
        select set_config('opengeni.account_id', ${accountId}, true),
          set_config('opengeni.workspace_id', ${workspaceId}, true)`;
      await tx`
        insert into sessions (
          account_id, workspace_id, initial_message, model, reasoning_effort, latency_mode,
          sandbox_backend, sandbox_group_id, tool_policy, metadata,
          created_by_kind, created_by_subject_id, created_by_context
        )
        select ${accountId}, ${workspaceId}, 'bulk run ' || n, 'test-model', 'medium',
          'standard', 'none', gen_random_uuid(),
          jsonb_build_object('mode', 'explicit', 'inheritedFromSessionId', null),
          jsonb_build_object('scheduledTaskId', ${bulkTask}::text),
          'service', 'scheduler', jsonb_build_object('scheduledTaskId', ${bulkTask}::text)
        from generate_series(1, 1100) n`;
    });
    const activity = async () =>
      (
        await admin<{ activity: string }[]>`
          select string_agg(
            s.id::text || ':' || s.activity_xid::text || ':' || c.activity_xid::text
              || ':' || c.activity_at::text,
            ',' order by s.id) as activity
          from sessions s join session_event_cursors c on c.session_id = s.id
          where s.workspace_id = ${workspaceId}`
      )[0]!.activity;
    const before = await activity();

    await migrate(owned!.ownerUrl);

    // The event cursor row carries the same value (its runs index orders
    // each automation's runs by activity).
    const filled = async () => {
      const rows = await admin<{ id: string; task: string | null; cursor_task: string | null }[]>`
        select s.id, s.scheduled_task_id as task, c.scheduled_task_id as cursor_task
        from sessions s join session_event_cursors c on c.session_id = s.id
        where s.workspace_id = ${workspaceId}`;
      for (const row of rows) expect(row.cursor_task).toBe(row.task);
      return new Map(rows.map((row) => [row.id, row.task]));
    };
    const afterFill = await filled();
    expect(afterFill.get(run)).toBe(taskId);
    expect([...afterFill.values()].filter((task) => task === bulkTask)).toHaveLength(1100);
    expect(afterFill.get(emptyKey)).toBeNull();
    expect(afterFill.get(numberKey)).toBeNull();
    expect(afterFill.get(forged)).toBeNull();
    expect(afterFill.get(legacy)).toBeNull();
    expect(afterFill.get(otherTask)).toBeNull();
    expect(afterFill.get(chat)).toBeNull();
    // The fill moves no chat in any list.
    expect(await activity()).toBe(before);

    const [state] = await admin<
      {
        forced: boolean;
        fenced: boolean;
        helper: boolean;
        policy: boolean;
        index_valid: boolean | null;
        created_index_valid: boolean | null;
      }[]
    >`
      select c.relforcerowsecurity as forced,
        exists(select 1 from pg_trigger t where t.tgrelid = c.oid
          and t.tgname = 'session_tenancy_workspace_fence' and t.tgenabled <> 'D') as fenced,
        to_regclass('public.sessions_scheduled_task_backfill_idx') is not null as helper,
        exists(select 1 from pg_policy p where p.polrelid = c.oid
          and p.polname = 'sessions_scheduled_task_id_backfill') as policy,
        (select i.indisvalid from pg_index i
          where i.indexrelid = to_regclass('public.session_event_cursors_scheduled_task_activity_idx'))
          as index_valid,
        (select i.indisvalid from pg_index i
          where i.indexrelid = to_regclass('public.sessions_scheduled_task_created_idx'))
          as created_index_valid
      from pg_class c where c.oid = 'public.sessions'::regclass`;
    expect(state).toEqual({
      forced: true,
      fenced: true,
      helper: false,
      policy: false,
      index_valid: true,
      created_index_valid: true,
    });

    // Every later write derives the column; a direct write cannot diverge.
    const later = await insertSession({ scheduledTaskId: taskId }, scheduler(taskId));
    const laterForged = await insertSession(
      { scheduledTaskId: taskId },
      { kind: "subject", subjectId: "user:forger", context: { scheduledTaskId: taskId } },
    );
    await admin.begin(async (tx) => {
      await tx`
        select set_config('opengeni.account_id', ${accountId}, true),
          set_config('opengeni.workspace_id', ${workspaceId}, true),
          pg_advisory_xact_lock_shared(hashtextextended('session-tenancy:' || ${workspaceId}, 0))`;
      await tx`update sessions set scheduled_task_id = 'forged' where id = ${chat}`;
      await tx`update sessions set metadata = metadata - 'scheduledTaskId' where id = ${run}`;
      await tx`
        update sessions set metadata = metadata || jsonb_build_object('scheduledTaskId', ${taskId}::text)
        where id = ${emptyKey}`;
    });
    const afterWrites = await filled();
    expect(afterWrites.get(later)).toBe(taskId);
    expect(afterWrites.get(laterForged)).toBeNull();
    expect(afterWrites.get(chat)).toBeNull();
    expect(afterWrites.get(run)).toBeNull();
    expect(afterWrites.get(emptyKey)).toBe(taskId);
  }, 300_000);
});
