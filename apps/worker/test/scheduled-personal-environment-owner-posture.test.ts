// A schedule that uses its person's own sandbox environment, kept in another
// workspace, from creation to a running attempt, under a database owner that
// bypasses row security and under the documented one that does not. Before
// migrations 2141 and 2142 the second owner found neither whose environment it
// was nor what the attempt had been admitted with, and refused every such
// schedule.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  claimSessionWorkForAttempt,
  createRig,
  createScheduledTask,
  createSession,
  type DbClient,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import {
  accessesLeftOpen,
  acquireOwnerPostureDatabase,
  ownerPostures,
  underOwnerPosture,
  type OwnerPosture,
  type OwnerPostureDatabase,
} from "../../../packages/db/test/helpers/owner-posture";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

let database: OwnerPostureDatabase;

beforeAll(async () => {
  database = await acquireOwnerPostureDatabase("scheduled-personal-environment");
}, 300_000);

afterAll(async () => {
  await database?.release();
}, 180_000);

afterEach(async () => {
  expect(await accessesLeftOpen(database.admin)).toEqual([]);
}, 180_000);

type Fixture = Awaited<ReturnType<typeof fixture>>;

/** A person in a shared workspace whose own environment is in their Personal workspace. */
async function fixture(client: DbClient) {
  const admin = database.admin;
  const subjectId = `user:schedule-${crypto.randomUUID()}`;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('Schedules') returning id`;
  const accountId = account!.id;
  const workspace = async (name: string) => {
    const [row] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name) values (${accountId}, ${name}) returning id`;
    await admin`insert into workspace_inference_controls (workspace_id, account_id)
      values (${row!.id}, ${accountId})`;
    return row!.id;
  };
  const personalWorkspaceId = await workspace("Personal");
  const workspaceId = await workspace("Shared");
  const [membership] = await admin<{ id: string }[]>`
    insert into organization_memberships
      (account_id, subject_id, status, personal_workspace_id, authorization_revision)
    values (${accountId}, ${subjectId}, 'active', ${personalWorkspaceId}, 1) returning id`;
  await admin`
    insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
    values (${accountId}, ${workspaceId}, ${subjectId}, 'owner', '[]'::jsonb)`;
  const rig = await createRig(client.db, {
    accountId,
    workspaceId: personalWorkspaceId,
    scope: "user",
    subjectId,
    name: "Mine",
  });
  const [grant] = await admin<{ id: string }[]>`
    insert into organization_user_resource_grants (
      account_id, authority_id, owner_organization_membership_id, workspace_id, action, mode,
      context, generation, status
    ) select ${accountId}, authority.id, ${membership!.id}, ${workspaceId}, 'rig.use', 'always',
      'workspace_shared', authority.generation, 'active'
    from organization_user_resource_authorities authority
    join rigs rig on rig.authority_id = authority.id where rig.id = ${rig.id}
    returning id`;
  return { accountId, workspaceId, subjectId, rig, grantId: grant!.id };
}

/** A chat in the shared workspace, one that already uses the environment by default. */
async function chat(client: DbClient, value: Fixture, environment = true) {
  return createSession(client.db, {
    accountId: value.accountId,
    workspaceId: value.workspaceId,
    subjectId: value.subjectId,
    createdBy: { kind: "subject", subjectId: value.subjectId },
    initialMessage: "target",
    resources: [],
    tools: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    ...(environment ? { rigId: value.rig.id, rigVersionId: value.rig.activeVersion!.id } : {}),
  });
}

const schedule = (client: DbClient, value: Fixture, targetSessionId?: string, environment = true) =>
  createScheduledTask(client.db, {
    accountId: value.accountId,
    workspaceId: value.workspaceId,
    createdBy: { kind: "subject", subjectId: value.subjectId },
    name: "nightly",
    status: "active",
    schedule: { type: "manual" },
    temporalScheduleId: `posture-${crypto.randomUUID()}`,
    ...(targetSessionId
      ? { runMode: "existing_session" as const, targetSessionId }
      : { runMode: "new_session_per_run" as const }),
    overlapPolicy: "allow_concurrent",
    agentConfig: { prompt: "use my environment", resources: [], tools: [], metadata: {} },
    ...(environment ? { rigId: value.rig.id } : {}),
    metadata: {},
  });

async function dispatch(client: DbClient, value: Fixture, taskId: string) {
  return createScheduledTaskActivities(
    async () =>
      ({
        settings: testSettings({ databaseUrl: database.appUrl, sandboxBackend: "none" }),
        db: client.db,
        bus: new MemoryEventBus(),
      }) as unknown as ActivityServices,
  ).dispatchScheduledTaskRun({
    workspaceId: value.workspaceId,
    taskId,
    triggerType: "scheduled",
    producerKey: `posture-${crypto.randomUUID()}`,
  });
}

async function attempt(client: DbClient, value: Fixture, sessionId: string) {
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, value.workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  return { attemptId, claimed };
}

const runs = (taskId: string) => database.admin<{ status: string; error: string | null }[]>`
  select status, error from scheduled_task_runs where task_id = ${taskId} order by created_at`;

const admitted = (attemptId: string) => database.admin<Record<string, unknown>[]>`
  select resource_kind as kind, resource_id as id, grant_id as "grantId", grant_mode as mode
  from session_attempt_personal_resource_snapshots where attempt_id = ${attemptId}`;

/** The person allowed the environment for one run in this chat only. */
const allowOnce = (value: Fixture, sessionId: string) => database.admin`
  update organization_user_resource_grants grant_value
  set mode = 'once', session_id = session.id, context = session.visibility,
    authority_epoch = session.authority_epoch, updated_at = now()
  from sessions session
  where grant_value.id = ${value.grantId} and session.id = ${sessionId}`;

async function spent(value: Fixture) {
  const [row] = await database.admin<{ status: string; receipts: number }[]>`
    select status, (select count(*)::int from personal_resource_once_consumption_receipts
      where grant_id = ${value.grantId}) as receipts
    from organization_user_resource_grants where id = ${value.grantId}`;
  return row;
}

const under = <T>(posture: OwnerPosture, body: (client: DbClient) => Promise<T>) =>
  underOwnerPosture(database, posture, body);

describe.each([...ownerPostures])("a schedule with a personal environment, owner %s", (posture) => {
  test("runs with the environment and the grant it was created with", async () => {
    await under(posture, async (client) => {
      const value = await fixture(client);
      const task = await schedule(client, value);
      const result = await dispatch(client, value, task.id);
      expect(result).toMatchObject({ action: "start" });
      const { attemptId, claimed } = await attempt(client, value, (result as any).sessionId);
      expect(claimed.action).toBe("claimed");
      expect([...(await admitted(attemptId))]).toEqual([
        { kind: "rig", id: value.rig.id, grantId: value.grantId, mode: "always" },
      ]);
      expect((await runs(task.id)).map((run) => run.status)).toEqual(["dispatched"]);
    });
  }, 180_000);

  test("runs without one, and closes every access it opened", async () => {
    await under(posture, async (client) => {
      const value = await fixture(client);
      const task = await schedule(client, value, undefined, false);
      const result = await dispatch(client, value, task.id);
      expect(result).toMatchObject({ action: "start" });
      const { attemptId, claimed } = await attempt(client, value, (result as any).sessionId);
      expect(claimed.action).toBe("claimed");
      expect([...(await admitted(attemptId))]).toEqual([]);
      // afterEach looks for what was left open.
    });
  }, 180_000);

  test("closes its access when the chat it should write in is gone", async () => {
    await under(posture, async (client) => {
      const value = await fixture(client);
      const session = await chat(client, value);
      const task = await schedule(client, value, session.id);
      await database.admin`update sessions set status = 'cancelled' where id = ${session.id}`;
      await dispatch(client, value, task.id);
      expect([...(await runs(task.id))]).toEqual([
        { status: "skipped", error: "session_cancelled" },
      ]);
      expect(await accessesLeftOpen(database.admin)).toEqual([]);

      const plain = await chat(client, value, false);
      const plainTask = await schedule(client, value, plain.id, false);
      await database.admin`
        update scheduled_tasks set reusable_session_id = null where id = ${plainTask.id}`;
      await dispatch(client, value, plainTask.id);
      expect([...(await runs(plainTask.id))]).toEqual([
        { status: "failed", error: "scheduled_target_session_unavailable" },
      ]);
    });
  }, 180_000);

  test("spends a one-time grant on one run and refuses the next", async () => {
    await under(posture, async (client) => {
      const value = await fixture(client);
      const session = await chat(client, value);
      await allowOnce(value, session.id);
      const task = await schedule(client, value, session.id);
      expect(await dispatch(client, value, task.id)).toMatchObject({
        action: "signal",
        sessionId: session.id,
      });
      const { attemptId, claimed } = await attempt(client, value, session.id);
      expect(claimed.action).toBe("claimed");
      expect([...(await admitted(attemptId))]).toEqual([
        { kind: "rig", id: value.rig.id, grantId: value.grantId, mode: "once" },
      ]);
      expect(await spent(value)).toEqual({ status: "consumed", receipts: 1 });

      const second = await dispatch(client, value, task.id);
      expect(second).toEqual({
        action: "blocked",
        reason: "scheduled_authority_exhausted",
      } as never);
      expect([...(await runs(task.id))]).toEqual([
        { status: "dispatched", error: null },
        { status: "failed", error: "scheduled_authority_exhausted" },
      ]);
    });
  }, 180_000);

  test("lets two attempts at one run take turns on its one-time grant", async () => {
    await under(posture, async (client) => {
      const value = await fixture(client);
      const session = await chat(client, value);
      await allowOnce(value, session.id);
      const task = await schedule(client, value, session.id);
      expect(await dispatch(client, value, task.id)).toMatchObject({ action: "signal" });

      const results = await Promise.allSettled([
        attempt(client, value, session.id),
        attempt(client, value, session.id),
      ]);
      const claimed = results.flatMap((result) =>
        result.status === "fulfilled" && result.value.claimed.action === "claimed"
          ? [result.value.attemptId]
          : [],
      );
      expect(claimed).toHaveLength(1);
      expect(await spent(value)).toEqual({ status: "consumed", receipts: 1 });

      // The claim locks the run itself. The routine that hands the grant to the
      // next attempt must not rely on that: it can't lock the grant's receipt.
      const waiting = await database.admin.begin(async (holder) => {
        await holder`select 1 from scheduled_task_runs where task_id = ${task.id} for share`;
        return database.admin
          .begin(async (tx) => {
            await tx`set local lock_timeout = '1s'`;
            await tx`select set_config('opengeni.account_id', ${value.accountId}, true),
              set_config('opengeni.workspace_id', ${value.workspaceId}, true),
              set_config('opengeni.session_variable_set_attachments_v1', '1', true)`;
            await tx`insert into session_turn_attempts
              select (jsonb_populate_record(entry, ${tx.json({ id: crypto.randomUUID() })})).*
              from session_turn_attempts entry where id = ${claimed[0]!}`;
          })
          .then(
            () => null,
            (error: { code: string; where: string }) => error,
          );
      });
      expect(waiting?.code).toBe("55P03");
      expect(waiting?.where).toContain("prepare_scheduled_task_attempt_once_grants()");
    });
  }, 180_000);
});
