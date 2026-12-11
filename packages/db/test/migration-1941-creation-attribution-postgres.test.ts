// Migration 1941 adds the creation attribution check NOT VALID, and 1942
// validates it. It runs as the production migration owner (NOSUPERUSER
// NOBYPASSRLS). The previous release's representations (the historical
// 'unattributed-legacy' default and an attributed subject) must survive both
// steps unchanged, and the check must refuse what no creation path writes as
// soon as 1941 is in, before validation.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
const first = "1941_session_turn_live_subscription_authority.sql";
const validation = "1942_validate_session_turn_live_subscription_authority.sql";
const constraint = "session_turns_creation_attribution_check";
const realDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let owned: OwnerMigratedTestDatabase | null = null;
let prefix: string | null = null;

beforeAll(async () => {
  if (!realDatabase) return;
  owned = await acquireOwnerMigratedTestDatabase("session-turn-creation-attribution");
  if (!owned) throw new Error("Real PostgreSQL is required for the 1941 attribution check");
  prefix = await mkdtemp(join(tmpdir(), "opengeni-before-turn-attribution-"));
  for (const file of await readdir(directory)) {
    if (file.endsWith(".sql") && file < first) {
      await copyFile(join(directory, file), join(prefix, file));
    }
  }
  await migrate(owned.ownerUrl, undefined, { migrationsDirectory: prefix });
}, 900_000);

afterAll(async () => {
  await owned?.release();
  if (prefix) await rm(prefix, { recursive: true, force: true });
}, 180_000);

describe.skipIf(!realDatabase)("1941/1942 creation attribution check", () => {
  test("the previous release's attribution survives rolling validation, and bad values are refused", async () => {
    const { admin } = owned!;
    const [account] = await admin<{ id: string }[]>`
      insert into managed_accounts (name) values ('turn attribution') returning id`;
    const [workspace] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name) values (${account!.id}, 'turn attribution')
      returning id`;
    await admin`insert into workspace_inference_controls (workspace_id, account_id)
      values (${workspace!.id}, ${account!.id})`;
    const [session] = await admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${account!.id}, true),
        set_config('opengeni.workspace_id', ${workspace!.id}, true)`;
      return tx<{ id: string }[]>`
        insert into sessions (account_id, workspace_id, initial_message, model, sandbox_backend,
          sandbox_group_id, tool_policy, reasoning_effort, latency_mode)
        values (${account!.id}, ${workspace!.id}, 'opening', 'test', 'none', gen_random_uuid(),
          '{"mode":"explicit","inheritedFromSessionId":null}', 'low', 'standard') returning id`;
    });
    // Raw writes, as a previous binary's SQL writes them.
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
        insert into session_turns (account_id, workspace_id, session_id, position, source, status,
          prompt, model, reasoning_effort, sandbox_backend, temporal_workflow_id, trigger_event_id)
        values (${account!.id}, ${workspace!.id}, ${session!.id}, 1, 'api', 'completed', 'legacy',
          'test', 'low', 'none', ${`session-${session!.id}`}, gen_random_uuid())
        returning initiator_subject_id, initiator_context`,
    );
    expect(legacy).toEqual({
      initiator_subject_id: "unattributed-legacy",
      initiator_context: { backfill: true },
    });
    const subject = (position: number, principal: string, context: string, source = "user") =>
      write(
        (tx) => tx`
          insert into session_turns (account_id, workspace_id, session_id, position, source, status,
            prompt, model, reasoning_effort, initiator_kind, initiator_subject_id,
            initiator_context, sandbox_backend, temporal_workflow_id, trigger_event_id)
          values (${account!.id}, ${workspace!.id}, ${session!.id}, ${position}, ${source},
            'completed', 'person', 'test', 'low', 'subject', ${principal}, ${context}::text::jsonb,
            'none', ${`session-${session!.id}`}, gen_random_uuid())`,
      );
    await subject(2, "test-subject", "{}");
    const census = () => admin<{ turns: number }[]>`
      select source, initiator_kind, initiator_subject_id, initiator_context,
        count(*)::int as turns
      from session_turns where session_id = ${session!.id}
      group by 1, 2, 3, 4 order by 1, 2, 3`;
    const before = await census();
    expect(before.reduce((sum, row) => sum + row.turns, 0)).toBe(2);
    const validated = async () =>
      (
        await admin<{ convalidated: boolean }[]>`
          select convalidated from pg_constraint
          where conrelid = 'session_turns'::regclass and conname = ${constraint}`
      )[0]?.convalidated;
    expect(await validated()).toBeUndefined();

    // 1941 only: the check is in, not yet validated.
    for (const file of await readdir(directory)) {
      if (file.endsWith(".sql") && file >= first && file < validation) {
        await copyFile(join(directory, file), join(prefix!, file));
      }
    }
    await migrate(owned!.ownerUrl, undefined, { migrationsDirectory: prefix! });
    expect(await validated()).toBe(false);
    for (const refused of [
      () => subject(3, " ", "{}"),
      () => subject(3, "test-subject", "null"),
      () => subject(3, "test-subject", "[]"),
      () => subject(3, "test-subject", "{}", "webhook"),
    ]) {
      await expect(refused()).rejects.toMatchObject({ code: "23514", constraint_name: constraint });
    }
    expect(await census()).toEqual(before);

    // 1942 and everything after it.
    await migrate(owned!.ownerUrl);
    expect(await validated()).toBe(true);
    expect(await census()).toEqual(before);
    await subject(3, "test-subject", "{}");
    expect((await census()).reduce((sum, row) => sum + row.turns, 0)).toBe(3);
  }, 300_000);
});
