import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TransactionSql } from "postgres";
import {
  acquireOwnerMigratedTestDatabase,
  type OwnerMigratedTestDatabase,
} from "@opengeni/testing/shared-pg";
import { migrate } from "../src/migrate";

const directory = join(import.meta.dir, "../drizzle");
const first = "1901_session_wait_or_compaction_inventory_index.sql";
const validation = "1905_validate_session_turn_creation_authority.sql";
const constraint = "session_turns_creation_attribution_chk";
let db: OwnerMigratedTestDatabase | null = null;
let oldSchema: string | null = null;

beforeAll(async () => {
  db = await acquireOwnerMigratedTestDatabase("session-turn-creation-authority");
  if (!db) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  oldSchema = await mkdtemp(join(tmpdir(), "opengeni-before-turn-attribution-"));
  for (const file of await readdir(directory)) {
    if (file.endsWith(".sql") && file < first)
      await copyFile(join(directory, file), join(oldSchema, file));
  }
  await migrate(db.ownerUrl, undefined, { migrationsDirectory: oldSchema });
}, 900_000);

afterAll(async () => {
  await db?.release();
  if (oldSchema) await rm(oldSchema, { recursive: true, force: true });
}, 180_000);

test("the previous origin and authority representations survive rolling validation", async () => {
  if (!db || !oldSchema) return;
  const { admin } = db;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('turn compatibility') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'turn compatibility') returning id`;
  await admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const [session] = await admin.begin(async (tx) => {
    await tx`select set_config('opengeni.account_id', ${account!.id}, true),
      set_config('opengeni.workspace_id', ${workspace!.id}, true)`;
    return tx<{ id: string }[]>`
    insert into sessions (account_id, workspace_id, initial_message, model, sandbox_backend, sandbox_group_id, tool_policy, reasoning_effort, latency_mode)
    values (${account!.id}, ${workspace!.id}, 'opening', 'test', 'none', gen_random_uuid(),
      '{"mode":"explicit","inheritedFromSessionId":null}', 'low', 'standard') returning id`;
  });
  const write = <T>(insert: (tx: TransactionSql) => Promise<T>) =>
    admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${account!.id}, true),
        set_config('opengeni.workspace_id', ${workspace!.id}, true),
        set_config('opengeni.session_variable_set_attachments_v1', '1', true),
        set_config('opengeni.shared_personal_choice_v1', '1', true)`;
      return insert(tx);
    });
  const [legacy] = await write(
    (tx) => tx`
    insert into session_turns (account_id, workspace_id, session_id, position, source, status, prompt,
      model, reasoning_effort, sandbox_backend, temporal_workflow_id, trigger_event_id)
    values (${account!.id}, ${workspace!.id}, ${session!.id}, 1, 'api', 'completed', 'legacy', 'test', 'low',
      'none', ${`session-${session!.id}`}, gen_random_uuid())
    returning initiator_subject_id, initiator_context`,
  );
  expect(legacy).toEqual({
    initiator_subject_id: "unattributed-legacy",
    initiator_context: { backfill: true },
  });
  const subject = async (position: number, principal: string, context: string) =>
    await write(
      (tx) => tx`
    insert into session_turns (account_id, workspace_id, session_id, position, source, status, prompt,
      model, reasoning_effort, initiator_kind, initiator_subject_id, initiator_context,
      sandbox_backend, temporal_workflow_id, trigger_event_id)
    values (${account!.id}, ${workspace!.id}, ${session!.id}, ${position}, 'user', 'completed', 'person',
      'test', 'low', 'subject', ${principal}, ${context}::text::jsonb,
      'none', ${`session-${session!.id}`}, gen_random_uuid())`,
    );
  await subject(2, "test-subject", "{}");

  const census = () => admin<{ turns: number }[]>`
    select source, initiator_kind, initiator_subject_id, initiator_context, count(*)::int as turns
      from session_turns where session_id = ${session!.id}
      group by 1, 2, 3, 4 order by 1, 2, 3`;
  const before = await census();
  expect(before.reduce((sum, record) => sum + record.turns, 0)).toBe(2);
  const validated = async () =>
    (
      await admin<{ convalidated: boolean }[]>`
      select convalidated from pg_constraint where conrelid = 'session_turns'::regclass and conname = ${constraint}`
    )[0]?.convalidated;

  for (const file of await readdir(directory)) {
    if (file.endsWith(".sql") && file >= first && file < validation)
      await copyFile(join(directory, file), join(oldSchema, file));
  }
  await migrate(db.ownerUrl, undefined, { migrationsDirectory: oldSchema });
  expect(await validated()).toBe(false);
  await expect(subject(3, " ", "{}")).rejects.toMatchObject({
    code: "23514",
    constraint_name: constraint,
  });
  await expect(subject(3, "test-subject", "null")).rejects.toMatchObject({
    code: "23514",
    constraint_name: constraint,
  });
  expect(await census()).toEqual(before);
  const [invalid] = await admin<{ count: number }[]>`
    select count(*)::int as count from session_turns where source is null
      or initiator_kind is null or nullif(btrim(initiator_subject_id), '') is null
      or jsonb_typeof(initiator_context) is distinct from 'object'`;
  expect(invalid?.count).toBe(0);

  await migrate(db.ownerUrl, undefined, { migrationsDirectory: directory });
  expect(await validated()).toBe(true);
  expect(await census()).toEqual(before);
  await subject(3, "test-subject", "{}");
  expect((await census()).reduce((sum, record) => sum + record.turns, 0)).toBe(3);
}, 180_000);
