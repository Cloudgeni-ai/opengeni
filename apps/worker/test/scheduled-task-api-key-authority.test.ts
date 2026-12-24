import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CreateScheduledTaskRequest, type AccessGrant, type Permission } from "@opengeni/contracts";
import {
  assertScheduledTaskMutationOwner,
  createValidatedScheduledTask,
  listScheduledTaskAccessAttention,
  scheduledTaskAttentionScope,
} from "@opengeni/core";
import {
  createDb,
  createScheduledTaskRun,
  getSession,
  getScheduledTaskRunAcceptedExecution,
  listScheduledTaskRuns,
  updateScheduledTask,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

/**
 * An embedding product's backend manages schedules with an organization API
 * key. A key is a machine principal, never a person: its schedules have no
 * owner, run under service authority, and a refused occurrence is a visible
 * terminal run rather than an invisible retried activity failure.
 */

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-scheduled-task-api-key-authority");
  if (!shared) {
    available = false;
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("Scheduled task API-key authority verification requires PostgreSQL");
    }
    console.warn("[worker-scheduled-task-api-key-authority] PostgreSQL unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

function settings() {
  return testSettings({ databaseUrl: shared!.appUrl, sandboxBackend: "none" });
}

function scheduler(overrides: Parameters<typeof testSettings>[0] = {}) {
  return createScheduledTaskActivities(
    async () =>
      ({
        settings: { ...settings(), ...overrides },
        db: client.db,
        bus: new MemoryEventBus(),
        wakeSessionWorkflow: async () => undefined,
      }) as unknown as ActivityServices,
  );
}

async function workspaceFixture() {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('scheduled api key authority') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${account!.id}, 'Embedded team') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

type Fixture = Awaited<ReturnType<typeof workspaceFixture>>;

const KEY_PERMISSIONS: Permission[] = [
  "workspace:read",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
  "sessions:read",
  "sessions:create",
];

/** The workspace grant `resolveWorkspaceAccess` derives for an organization key. */
function organizationKey(workspace: Fixture, keyId = crypto.randomUUID()): AccessGrant {
  return {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    subjectId: `api_key:${keyId}`,
    subjectLabel: "Embedding backend",
    principalKind: "api_key",
    permissions: KEY_PERMISSIONS,
  };
}

async function createWithKey(
  workspace: Fixture,
  key: AccessGrant,
  schedule: Record<string, unknown>,
  agentConfig: Record<string, unknown> = {},
  settingsOverrides: Parameters<typeof testSettings>[0] = {},
) {
  return await createValidatedScheduledTask({
    settings: { ...settings(), ...settingsOverrides },
    db: client.db,
    objectStorage: null,
    grant: key,
    payload: CreateScheduledTaskRequest.parse({
      name: "Embedded digest",
      schedule,
      agentConfig: { prompt: "Summarize today's activity", ...agentConfig },
    }),
  });
}

describe("organization API key scheduled tasks", () => {
  test("rescheduling invalidates only fresh clock admissions, not accepted producers", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const task = await createWithKey(workspace, organizationKey(workspace), {
      type: "interval",
      everySeconds: 3600,
    });
    const input = {
      workspaceId: task.workspaceId,
      taskId: task.id,
      triggerType: "scheduled" as const,
      clockRevision: 0,
      producerKey: `clock:${crypto.randomUUID()}`,
    };
    const first = await scheduler().dispatchScheduledTaskRun(input);
    expect(first.action).toBe("start");
    await updateScheduledTask(client.db, task.workspaceId, task.id, {
      schedule: {
        type: "once",
        timeZone: "UTC",
        runAt: new Date(Date.now() + 3600000).toISOString(),
      },
    });
    const stale = { ...input, producerKey: `clock:${crypto.randomUUID()}` };
    expect(await scheduler().dispatchScheduledTaskRun(stale)).toEqual({
      action: "blocked",
      reason: "scheduled_fire_obsolete",
    });
    expect(await scheduler().dispatchScheduledTaskRun(input)).toMatchObject({
      action: "start",
      sessionId: (first as { sessionId: string }).sessionId,
    });
    expect(await listScheduledTaskRuns(client.db, task.workspaceId, task.id, 10)).toHaveLength(1);
  }, 180_000);

  for (const [label, schedule, triggerType] of [
    ["once", { type: "once", runAt: new Date(Date.now() + 3_600_000).toISOString() }, "scheduled"],
    ["interval", { type: "interval", everySeconds: 3600 }, "scheduled"],
    ["manual", { type: "manual" }, "manual"],
  ] as const) {
    test(`a ${label} task created by an organization key runs under service authority`, async () => {
      if (!available) return;
      const workspace = await workspaceFixture();
      const key = organizationKey(workspace);
      const task = await createWithKey(workspace, key, schedule);
      // A key is not a person: the schedule has no owner, while the key stays
      // the audited creator.
      expect(task.ownerSubjectId).toBeNull();
      expect(task.createdBy).toMatchObject({
        kind: "service",
        subjectId: key.subjectId,
      });

      const dispatched = await scheduler().dispatchScheduledTaskRun({
        workspaceId: workspace.workspaceId,
        taskId: task.id,
        triggerType,
        producerKey: `api-key-schedule:${crypto.randomUUID()}`,
        ...(triggerType === "manual"
          ? {
              initiator: { kind: "subject" as const, subjectId: key.subjectId },
            }
          : {}),
      });
      expect(dispatched).toMatchObject({
        action: "start",
        workspaceId: workspace.workspaceId,
      });

      const runs = await listScheduledTaskRuns(client.db, workspace.workspaceId, task.id, 10);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: "dispatched", error: null });
      const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
        workspaceId: workspace.workspaceId,
        runId: runs[0]!.id,
      });
      expect(accepted?.causalHumanSubjectId).toBeNull();
      expect(accepted?.causalHumanAuthority).toBeNull();
    }, 180_000);
  }

  test("the key that created a schedule can still change it, and so can people who manage schedules", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const key = organizationKey(workspace);
    const task = await createWithKey(workspace, key, { type: "manual" });
    await assertScheduledTaskMutationOwner(client.db, key, task.id);
    await assertScheduledTaskMutationOwner(client.db, organizationKey(workspace), task.id);
    // A key sees schedules without an owner on the attention list.
    expect(scheduledTaskAttentionScope(key)).toMatchObject({
      includeOwnerless: true,
    });
    // The SDK's listScheduledTaskAccessAttention for that key succeeds.
    const errors: unknown[] = [];
    expect(
      await listScheduledTaskAccessAttention({
        db: client.db,
        settings: settings(),
        grant: key,
        onError: (error) => errors.push(error),
      }),
    ).toEqual([]);
    expect(errors).toEqual([]);
  }, 180_000);

  test("an unavailable Connected Machine target is a visible terminal run, not a thrown retry", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const key = organizationKey(workspace);
    const task = await createWithKey(workspace, key, { type: "manual" });
    // The machine the task names no longer exists.
    await admin`update scheduled_tasks
      set agent_config = agent_config || ${admin.json({
        machineTarget: { targetSandboxId: crypto.randomUUID() },
      })}
      where id = ${task.id}`;
    const input = {
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      triggerType: "manual" as const,
      producerKey: `machine-target:${crypto.randomUUID()}`,
      initiator: { kind: "subject" as const, subjectId: key.subjectId },
    };
    const expected = {
      action: "blocked",
      reason: "machine_target_unavailable",
      runId: expect.any(String),
      refusal: { version: 1, reason: "machine_target_unavailable", retryable: false },
    };
    expect(await scheduler().dispatchScheduledTaskRun(input)).toEqual(expected);
    expect(await scheduler().dispatchScheduledTaskRun(input)).toEqual(expected);
    const runs = await listScheduledTaskRuns(client.db, workspace.workspaceId, task.id, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "failed", error: "machine_target_unavailable" });
  }, 180_000);

  test("a sandbox backend the deployment does not serve is refused at save and at admission", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const key = organizationKey(workspace);
    const cloud = {
      sandboxBackend: "modal" as const,
      modalTokenId: "test-modal-token-id",
      modalTokenSecret: "test-modal-token-secret",
    };
    await expect(
      createWithKey(workspace, key, { type: "manual" }, { sandboxBackend: "local" }, cloud),
    ).rejects.toMatchObject({
      status: 422,
      message: expect.stringContaining('sandboxBackend "local" is not available'),
    });
    // Saved while the deployment served it (or before this check existed); the
    // deployment now serves only modal, so no session may be built on the host.
    const task = await createWithKey(
      workspace,
      key,
      { type: "manual" },
      { sandboxBackend: "local" },
      { sandboxBackend: "local" },
    );
    const result = await scheduler(cloud).dispatchScheduledTaskRun({
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      triggerType: "manual",
      producerKey: `unserved-backend:${crypto.randomUUID()}`,
      initiator: { kind: "subject", subjectId: key.subjectId },
    });
    expect(result).toMatchObject({
      action: "blocked",
      reason: "machine_target_unavailable",
      refusal: { version: 1, reason: "machine_target_unavailable", retryable: false },
    });
    const [sessions] = await admin<{ count: number }[]>`
      select count(*)::int as count from sessions where workspace_id = ${workspace.workspaceId}`;
    expect(sessions?.count).toBe(0);
    // The same task on a deployment that serves the backend still runs.
    const served = await scheduler({ sandboxBackend: "local" }).dispatchScheduledTaskRun({
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      triggerType: "manual",
      producerKey: `served-backend:${crypto.randomUUID()}`,
      initiator: { kind: "subject", subjectId: key.subjectId },
    });
    expect(served.action).toBe("start");
  }, 180_000);

  test("workspace default resolves for fresh runs while queued recovery keeps accepted placement", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const key = organizationKey(workspace);
    await admin`update workspaces set settings = settings || ${admin.json({ defaultExecutionTarget: { kind: "managed" } })} where id = ${workspace.workspaceId}`;
    const task = await createWithKey(
      workspace,
      key,
      { type: "manual" },
      { executionTarget: "workspace_default" },
      { sandboxBackend: "local" },
    );
    const first = await scheduler({
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
      sandboxSelfhostedEnabled: true,
    }).dispatchScheduledTaskRun({
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey: `default-first:${crypto.randomUUID()}`,
    });
    expect(first.action).toBe("start");
    const [run] = await listScheduledTaskRuns(client.db, workspace.workspaceId, task.id, 10);
    const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
      workspaceId: workspace.workspaceId,
      runId: run!.id,
    });
    expect(accepted?.resolvedMachineTarget).toBeNull();
    expect(accepted?.task.agentConfig.executionTarget).toBe("workspace_default");
    const recoveryRunId = crypto.randomUUID();
    const recoveryProducer = `default-recovery:${crypto.randomUUID()}`;
    await createScheduledTaskRun(client.db, {
      runId: recoveryRunId,
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      taskAuthorityRevision: task.authorityRevision,
      taskExecutionDigest: task.executionDigest,
      triggerType: "scheduled",
      producerKey: recoveryProducer,
      acceptedExecutionSnapshot: {
        ...accepted!,
        generatedSessionBinding: {
          ...accepted!.generatedSessionBinding!,
          createIdempotencyKey: `scheduled-task-run:${recoveryRunId}`,
        },
      },
    });
    // The configured machine was removed after acceptance. Accepted managed
    // work stays managed, while a new occurrence visibly refuses that target.
    await admin`update workspaces set settings = settings || ${admin.json({ defaultExecutionTarget: { kind: "machine", targetSandboxId: crypto.randomUUID() } })} where id = ${workspace.workspaceId}`;
    const recovered = await scheduler({
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
      sandboxSelfhostedEnabled: true,
    }).dispatchScheduledTaskRun({
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey: recoveryProducer,
    });
    expect(recovered.action).toBe("start");
    if (recovered.action !== "start") throw new Error("expected recovered session");
    expect(await getSession(client.db, workspace.workspaceId, recovered.sessionId)).toMatchObject({
      sandboxBackend: "local",
      activeSandboxId: null,
    });
    const fresh = await scheduler({
      sandboxBackend: "local",
      sandboxOwnershipEnabled: true,
      sandboxSelfhostedEnabled: true,
    }).dispatchScheduledTaskRun({
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey: `default-next:${crypto.randomUUID()}`,
    });
    expect(fresh).toMatchObject({ action: "blocked", reason: "machine_target_unavailable" });

    await admin`update workspaces set settings = settings || ${admin.json({ defaultExecutionTarget: { kind: "managed" } })} where id = ${workspace.workspaceId}`;
    expect(
      await scheduler().dispatchScheduledTaskRun({
        workspaceId: workspace.workspaceId,
        taskId: task.id,
        triggerType: "scheduled",
        producerKey: `managed-disabled:${crypto.randomUUID()}`,
      }),
    ).toMatchObject({ action: "blocked", reason: "machine_target_unavailable" });

    // An explicit managed schedule does not follow the broken default.
    const pinned = await createWithKey(
      workspace,
      key,
      { type: "manual" },
      { sandboxBackend: "none" },
    );
    expect(
      await scheduler({
        sandboxBackend: "local",
        sandboxOwnershipEnabled: true,
        sandboxSelfhostedEnabled: true,
      }).dispatchScheduledTaskRun({
        workspaceId: workspace.workspaceId,
        taskId: pinned.id,
        triggerType: "scheduled",
        producerKey: `explicit:${crypto.randomUUID()}`,
      }),
    ).toMatchObject({ action: "start" });
  }, 180_000);

  test("a task naming a model the catalog no longer offers is a visible terminal run", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const key = organizationKey(workspace);
    const task = await createWithKey(workspace, key, { type: "manual" });
    // The model was retired after the task was saved.
    await admin`update scheduled_tasks
      set agent_config = agent_config || ${admin.json({ model: "openai/retired-scheduled-model" })}
      where id = ${task.id}`;
    const input = {
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      triggerType: "manual" as const,
      producerKey: `retired-model:${crypto.randomUUID()}`,
      initiator: { kind: "subject" as const, subjectId: key.subjectId },
    };
    const expected = {
      action: "blocked",
      reason: "scheduled_model_unavailable",
      runId: expect.any(String),
      refusal: { version: 1, reason: "scheduled_model_unavailable", retryable: false },
    };
    expect(await scheduler().dispatchScheduledTaskRun(input)).toEqual(expected);
    // Redelivery replays the refusal instead of throwing into activity retries.
    expect(await scheduler().dispatchScheduledTaskRun(input)).toEqual(expected);
    const runs = await listScheduledTaskRuns(client.db, workspace.workspaceId, task.id, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "failed",
      error: "scheduled_model_unavailable",
      sessionId: null,
    });
  }, 180_000);

  test("an occurrence whose frozen owner authority cannot be proven is a visible failed run", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    // An owner with no recorded human revision authority behind this task
    // revision: the scheduler can never prove its authority.
    const owner = `user:unproven-${crypto.randomUUID()}`;
    const [row] = await admin.begin(async (tx) => {
      await tx`select set_config('opengeni.account_id', ${workspace.accountId}, true),
        set_config('opengeni.workspace_id', ${workspace.workspaceId}, true),
        set_config('opengeni.subject_id', ${owner}, true),
        set_config('opengeni.initiating_human_subject_id', ${owner}, true)`;
      return await tx<{ id: string }[]>`insert into scheduled_tasks
        (account_id, workspace_id, name, owner_subject_id, status, schedule,
         temporal_schedule_id, run_mode, overlap_policy, action, agent_config,
         created_by_kind, created_by_subject_id, metadata)
        values (${workspace.accountId}, ${workspace.workspaceId}, 'Unproven owner',
          ${owner}, 'active', ${admin.json({ type: "manual" })},
          ${`unproven-${crypto.randomUUID()}`}, 'new_session_per_run', 'skip',
          ${admin.json({ kind: "agent_turn" })},
          ${admin.json({ prompt: "Summarize", resources: [], tools: [] })},
          'subject', ${owner}, ${admin.json({})})
        returning id`;
    });
    const taskId = row!.id;
    const input = {
      workspaceId: workspace.workspaceId,
      taskId,
      triggerType: "scheduled" as const,
      producerKey: `unproven-owner:${crypto.randomUUID()}`,
    };
    const expected = {
      action: "blocked",
      reason: "scheduled_authority_unavailable",
      runId: expect.any(String),
      refusal: { version: 1, reason: "scheduled_authority_unavailable", retryable: false },
    };
    expect(await scheduler().dispatchScheduledTaskRun(input)).toEqual(expected);
    // A redelivered activity replays the recorded refusal instead of throwing.
    expect(await scheduler().dispatchScheduledTaskRun(input)).toEqual(expected);
    const runs = await listScheduledTaskRuns(client.db, workspace.workspaceId, taskId, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      status: "failed",
      error: "scheduled_authority_unavailable",
      sessionId: null,
      admissionRefusal: {
        version: 1,
        reason: "scheduled_authority_unavailable",
        retryable: false,
      },
    });
    expect(runs[0]!.completedAt).not.toBeNull();
  }, 180_000);
});
