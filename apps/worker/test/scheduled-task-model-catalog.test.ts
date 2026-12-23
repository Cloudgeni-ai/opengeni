import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { scheduledTaskAuthorityUpdateForGrant, validatedScheduledTaskUpdate } from "@opengeni/core";
import { TurnExecutionPolicyV1, UpdateScheduledTaskRequest } from "@opengeni/contracts";
import {
  bootstrapWorkspace,
  createDb,
  createOrganizationModelProviderCustomModel,
  createScheduledTask,
  createSession,
  createWorkspaceGatewayCustomModel,
  deleteWorkspaceGatewayCustomModel,
  encryptEnvironmentValue,
  getScheduledTaskRunByProducerKey,
  getScheduledTaskSubscriptionAuthority,
  getScheduledTaskRunAcceptedExecution,
  listSessions,
  listScheduledTaskRuns,
  lockActiveWorkspaceGatewayCustomModelForAdmission,
  type DbClient,
  updateScheduledTask,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";

async function acquireDatabase(): Promise<SharedTestDatabase | null> {
  const adminUrl = process.env.OPENGENI_TEST_POSTGRES_ADMIN_URL;
  const appUrl = process.env.OPENGENI_TEST_POSTGRES_APP_URL;
  if (!adminUrl && !appUrl) {
    return await acquireSharedTestDatabase("worker-scheduled-model-catalog");
  }
  if (!adminUrl || !appUrl) {
    throw new Error(
      "OPENGENI_TEST_POSTGRES_ADMIN_URL and OPENGENI_TEST_POSTGRES_APP_URL must be set together",
    );
  }
  const admin = postgres(adminUrl, { max: 4 });
  return {
    admin,
    adminUrl,
    appUrl,
    release: async () => await admin.end().catch(() => undefined),
  };
}

beforeAll(async () => {
  shared = await acquireDatabase();
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error("scheduled-task model catalog tests require real PostgreSQL");
    }
    available = false;
    console.warn("[worker-scheduled-model-catalog] PostgreSQL unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

async function waitForBlockedBackend(blockerPid: number, description: string): Promise<void> {
  if (!shared) throw new Error("scheduled-task model catalog fixture is unavailable");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [row] = await shared.admin<Array<{ waiting: boolean }>>`
      select exists (
        select 1
        from pg_stat_activity activity
        where activity.datname = current_database()
          and activity.state = 'active'
          and activity.wait_event_type = 'Lock'
          and ${blockerPid} = any(pg_blocking_pids(activity.pid))
      ) as waiting
    `;
    if (row?.waiting) return;
    await Bun.sleep(10);
  }
  throw new Error(`${description} did not block behind backend ${blockerPid}`);
}

async function waitForBackendBlockedBy(blockerPid: number, description: string): Promise<number> {
  if (!shared) throw new Error("scheduled-task model catalog fixture is unavailable");
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const [row] = await shared.admin<Array<{ pid: number }>>`
      select activity.pid::int as pid
      from pg_stat_activity activity
      where activity.datname = current_database()
        and activity.state = 'active'
        and activity.wait_event_type = 'Lock'
        and ${blockerPid} = any(pg_blocking_pids(activity.pid))
      order by activity.pid
      limit 1
    `;
    if (row) return row.pid;
    await Bun.sleep(10);
  }
  throw new Error(`${description} did not block behind backend ${blockerPid}`);
}

function activities(settings: Parameters<typeof testSettings>[0] = {}) {
  return createScheduledTaskActivities(
    async () =>
      ({
        settings: testSettings({
          databaseUrl: shared!.appUrl,
          sandboxBackend: "none",
          ...settings,
        }),
        db: client.db,
        bus: new MemoryEventBus(),
        wakeSessionWorkflow: async () => undefined,
      }) as unknown as ActivityServices,
  );
}

describe("scheduled-task model catalog retention (real PostgreSQL)", () => {
  test("keeps a retired custom Gateway model for an existing target session", async () => {
    if (!available) return;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `scheduled-model-account-${crypto.randomUUID()}`,
      accountName: "Scheduled model catalog account",
      workspaceExternalSource: "test",
      workspaceExternalId: `scheduled-model-workspace-${crypto.randomUUID()}`,
      workspaceName: "Scheduled model catalog workspace",
      subjectId: "user:scheduled-model-owner",
    });
    const grant = access.workspaceGrants[0]!;
    const [personal] = await shared!
      .admin`insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal model fixture') returning id`;
    await shared!
      .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${grant.accountId}, ${grant.subjectId}, 'active', ${personal!.id})`;
    const upstreamModelId = "anthropic/claude-sonnet-4.6";
    const productModelId = `workspace-gateway/${upstreamModelId}`;
    const customModel = await createWorkspaceGatewayCustomModel(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      upstreamModelId,
      operationId: crypto.randomUUID(),
      requestHash: "1".repeat(64),
      createdBySubjectId: grant.subjectId,
    });
    if (!customModel) throw new Error("custom model create unexpectedly conflicted");
    const session = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "Retired scheduled target model",
      resources: [],
      metadata: {},
      model: productModelId,
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const task = await createScheduledTask(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      name: "Continue retired scheduled target",
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `scheduled-model-${crypto.randomUUID()}`,
      runMode: "existing_session",
      targetSessionId: session.id,
      overlapPolicy: "allow_concurrent",
      agentConfig: {
        prompt: "Continue with the session's already accepted model",
        resources: [],
        tools: [],
        metadata: {},
      },
      metadata: {},
    });
    expect(
      await deleteWorkspaceGatewayCustomModel(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        customModelId: customModel.id,
        expectedVersion: customModel.version,
        operationId: crypto.randomUUID(),
        requestHash: "2".repeat(64),
      }),
    ).toMatchObject({ outcome: "success" });

    const result = await activities().dispatchScheduledTaskRun({
      workspaceId: grant.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey: `scheduled-model-${crypto.randomUUID()}`,
    });

    expect(result.action).toBe("signal");
    const [run] = await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 10);
    const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
      workspaceId: grant.workspaceId,
      runId: run!.id,
    });
    expect(accepted?.targetSessionExecution?.model).toBe(productModelId);
    expect(TurnExecutionPolicyV1.parse(accepted?.turnExecutionPolicy)).toMatchObject({
      productModelId,
      modelSource: "session",
    });
  }, 60_000);

  test("rejects a fresh generated-session occurrence when custom-model retirement wins", async () => {
    if (!available) return;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `scheduled-model-race-account-${crypto.randomUUID()}`,
      accountName: "Scheduled model race account",
      workspaceExternalSource: "test",
      workspaceExternalId: `scheduled-model-race-workspace-${crypto.randomUUID()}`,
      workspaceName: "Scheduled model race workspace",
      subjectId: "user:scheduled-model-race-owner",
    });
    const grant = access.workspaceGrants[0]!;
    const [personal] = await shared!
      .admin`insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal model fixture') returning id`;
    await shared!
      .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${grant.accountId}, ${grant.subjectId}, 'active', ${personal!.id})`;
    const upstreamModelId = `race/scheduled-occurrence-${crypto.randomUUID()}`;
    const productModelId = `workspace-gateway/${upstreamModelId}`;
    const customModel = await createWorkspaceGatewayCustomModel(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      upstreamModelId,
      operationId: crypto.randomUUID(),
      requestHash: "3".repeat(64),
      createdBySubjectId: grant.subjectId,
    });
    if (!customModel) throw new Error("custom model create unexpectedly conflicted");
    const task = await createScheduledTask(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      name: "Fresh custom-model occurrence retirement race",
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `scheduled-model-race-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: {
        prompt: "Run only while the selected custom model remains active",
        model: productModelId,
        resources: [],
        tools: [],
        metadata: {},
      },
      metadata: {},
    });
    const producerKey = `scheduled-model-race-${crypto.randomUUID()}`;
    let dispatchPromise: ReturnType<
      ReturnType<typeof activities>["dispatchScheduledTaskRun"]
    > | null = null;

    await shared!.admin.begin(async (barrier) => {
      const [backend] = await barrier<Array<{ pid: number }>>`select pg_backend_pid() as pid`;
      if (!backend) throw new Error("database barrier has no backend pid");
      await barrier`
        select pg_advisory_xact_lock(
          hashtextextended(${"workspace-gateway-custom-models:" + grant.workspaceId}, 0)
        )
      `;
      dispatchPromise = activities().dispatchScheduledTaskRun({
        workspaceId: grant.workspaceId,
        taskId: task.id,
        triggerType: "scheduled",
        producerKey,
      });
      await waitForBlockedBackend(backend.pid, "fresh scheduled custom-model occurrence");
      await barrier`
        update workspace_gateway_custom_models
        set retired_at = clock_timestamp(), updated_at = clock_timestamp()
        where id = ${customModel.id}::uuid
      `;
    });

    if (!dispatchPromise) throw new Error("scheduled occurrence dispatch was not started");
    // The refusal is recorded as a visible run instead of vanishing silently.
    expect(await dispatchPromise).toMatchObject({
      action: "blocked",
      reason: "scheduled_model_unavailable",
    });
    const runs = await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      admissionRefusal: { reason: "scheduled_model_unavailable" },
    });
    expect(await listSessions(client.db, grant.workspaceId, 10)).toHaveLength(0);
  }, 60_000);

  test("starts a fresh occurrence on an organization Claude model the organization serves", async () => {
    if (!available) return;
    const suffix = crypto.randomUUID();
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `scheduled-claude-account-${suffix}`,
      accountName: "Scheduled Claude account",
      workspaceExternalSource: "test",
      workspaceExternalId: `scheduled-claude-workspace-${suffix}`,
      workspaceName: "Scheduled Claude workspace",
      subjectId: `user:scheduled-claude-owner-${suffix}`,
    });
    const grant = access.workspaceGrants[0]!;
    const [personal] = await shared!
      .admin`insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal model fixture') returning id`;
    await shared!
      .admin`insert into organization_memberships (account_id, subject_id, role, status, personal_workspace_id) values (${grant.accountId}, ${grant.subjectId}, 'owner', 'active', ${personal!.id})`;
    await createOrganizationModelProviderCustomModel(client.db, {
      organizationId: grant.accountId,
      actorSubjectId: grant.subjectId,
      providerKind: "claude_subscription",
      upstreamModelId: "claude-opus-5-5",
      operationId: crypto.randomUUID(),
    });
    // The organization is on the shared subscription core with a serving
    // organization-wide Claude connection.
    const label = `scheduled-claude-${suffix}`;
    await shared!.admin`
      insert into subscription_connections (
        account_id, provider, kind, credential_encrypted, ownership, scope_kind,
        allow_personal_workspaces, provider_account_id, provider_subject_id, label, status
      ) values (
        ${grant.accountId}::uuid, 'claude', 'subscription',
        ${encryptEnvironmentValue(Buffer.alloc(32, 41), "scheduled-claude-credential")}, 'shared',
        'organization', true, ${label}, ${label}, ${label}, 'active'
      )`;
    const task = await createScheduledTask(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      ownerSubjectId: grant.subjectId,
      name: "Separate agent on an organization Claude model",
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `scheduled-claude-${suffix}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: {
        prompt: "Reply OK",
        model: "organization-claude-subscription/claude-opus-5-5",
        resources: [],
        tools: [],
        metadata: {},
      },
      metadata: {},
    });

    const result = await activities({ claudeSubscriptionEnabled: true }).dispatchScheduledTaskRun({
      workspaceId: grant.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey: `scheduled-claude-${suffix}`,
    });

    expect(result).toMatchObject({ action: "start" });
    const runs = await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 10);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.sessionId).toBeTruthy();
  }, 60_000);

  test.each([
    {
      provider: "antigravity",
      model: "antigravity/gemini-3-pro",
      providerState: { modelIds: ["antigravity/gemini-3-pro"], signedInAt: "2026-01-01T00:00:00Z" },
      settings: {
        antigravitySubscriptionEnabled: true,
        antigravitySubscriptionModels: ["gemini-3-pro"],
        antigravityClientVersion: "1.2.3",
        antigravityClientBuild: "1000000001",
      },
    },
    {
      provider: "codex",
      model: "codex/gpt-6.3-astra",
      providerState: { isFedramp: false },
      settings: { codexSubscriptionEnabled: true },
    },
  ])(
    "SUB-ELIG-05: refuses to turn on or run a schedule whose $provider model only a personal account it may not use serves",
    async ({ provider, model, providerState, settings }) => {
      if (!available) return;
      const suffix = crypto.randomUUID();
      const access = await bootstrapWorkspace(client.db, {
        accountExternalSource: "test",
        accountExternalId: `scheduled-personal-account-${suffix}`,
        accountName: "Scheduled personal account",
        workspaceExternalSource: "test",
        workspaceExternalId: `scheduled-personal-workspace-${suffix}`,
        workspaceName: "Scheduled personal workspace",
        subjectId: `user:scheduled-personal-owner-${suffix}`,
      });
      const grant = access.workspaceGrants[0]!;
      const [membership] = await shared!.admin<Array<{ id: string }>>`
      insert into organization_memberships
        (account_id, subject_id, role, status, personal_workspace_id)
      values (${grant.accountId}, ${grant.subjectId}, 'owner', 'active', ${grant.workspaceId})
      returning id`;
      const save = (name: string) =>
        createScheduledTask(client.db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          createdBy: { kind: "subject", subjectId: grant.subjectId },
          ownerSubjectId: grant.subjectId,
          name,
          status: "active",
          schedule: { type: "manual" },
          temporalScheduleId: `scheduled-personal-${crypto.randomUUID()}`,
          runMode: "new_session_per_run",
          overlapPolicy: "allow_concurrent",
          agentConfig: {
            prompt: "Reply OK",
            model,
            resources: [],
            tools: [],
            metadata: {},
          },
          metadata: {},
        });
      // Saved before the owner connected their account, so it froze none.
      const before = await save("Saved before connecting");
      const authorityId = crypto.randomUUID();
      const connectionId = crypto.randomUUID();
      const label = `scheduled-personal-${suffix}`;
      await shared!.admin`insert into organization_user_resource_authorities
      (id, account_id, organization_membership_id, resource_kind, resource_id, generation, status)
      values (${authorityId}, ${grant.accountId}, ${membership!.id}, 'subscription_connection',
        ${connectionId}, 1, 'active')`;
      await shared!.admin`insert into subscription_connections
      (id, account_id, provider, kind, ownership, scope_kind, owner_organization_membership_id,
        owner_subject_id, authority_id, authority_resource_kind, authority_generation,
        credential_encrypted, provider_account_id, provider_subject_id, label, status,
        provider_state)
      values (${connectionId}, ${grant.accountId}, ${provider}, 'subscription', 'personal', 'people',
        ${membership!.id}, ${grant.subjectId}, ${authorityId}, 'subscription_connection', 1,
        ${encryptEnvironmentValue(Buffer.alloc(32, 41), "scheduled-personal-credential")},
        ${label}, ${label}, ${label}, 'active',
        ${shared!.admin.json(providerState as never)})`;
      const dispatch = (taskId: string) =>
        activities(settings).dispatchScheduledTaskRun({
          workspaceId: grant.workspaceId!,
          taskId,
          triggerType: "scheduled",
          producerKey: `scheduled-personal-${crypto.randomUUID()}`,
        });
      const latestRun = async (taskId: string) =>
        (await listScheduledTaskRuns(client.db, grant.workspaceId!, taskId, 10))[0]!;
      const turnOn = async () =>
        await validatedScheduledTaskUpdate({
          settings: testSettings({
            databaseUrl: shared!.appUrl,
            sandboxBackend: "none",
            ...settings,
          }),
          db: client.db,
          objectStorage: null,
          grant: {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            subjectId: grant.subjectId,
            permissions: ["workspace:admin"],
          },
          existing: { ...before, status: "paused" },
          payload: UpdateScheduledTaskRequest.parse({ status: "active" }),
          authorizationSurface: "http",
        });
      await expect(turnOn()).rejects.toMatchObject({
        status: 422,
        message: expect.stringContaining("Create the automation again"),
      });
      // Why: a save records a new revision, but with the accounts frozen when
      // the schedule was created, so its runs still couldn't use this one. A
      // schedule created now can.
      const turnedOn = await updateScheduledTask(client.db, grant.workspaceId!, before.id, {
        status: "active",
        ...scheduledTaskAuthorityUpdateForGrant(
          {
            accountId: grant.accountId,
            workspaceId: grant.workspaceId!,
            subjectId: grant.subjectId,
            permissions: ["workspace:admin"],
          },
          before,
        ),
      });
      expect(turnedOn.authorityRevision).toBe(before.authorityRevision + 1);
      for (const [task, usable] of [
        [turnedOn, false],
        [await save("Saved after connecting"), true],
      ] as const) {
        const personal = usable ? [expect.objectContaining({ provider })] : [];
        expect(
          await getScheduledTaskSubscriptionAuthority(client.db, {
            workspaceId: grant.workspaceId!,
            taskId: task.id,
            taskAuthorityRevision: task.authorityRevision,
            revisionAuthorizerSubjectId: grant.subjectId,
          }),
        ).toMatchObject({ personal });
        const fired = await dispatch(task.id);
        if (!usable) {
          // Refused before a chat exists, so its owner is told once.
          expect(await latestRun(task.id)).toMatchObject({
            status: "failed",
            sessionId: null,
            error: "scheduled_model_unavailable",
            admissionRefusal: { reason: "scheduled_model_unavailable", retryable: false },
          });
          continue;
        }
        if (fired.action !== "start") throw new Error(`run did not start: ${fired.action}`);
        const [carried] = await shared!.admin`select subscription_authority as authority
          from session_system_updates where session_id = ${fired.sessionId}`;
        expect(carried!.authority).toMatchObject({ personal });
      }
      if (provider === "antigravity") return; // Its accounts are always personal.

      // A shared account that may serve the model but can't right now is a
      // passing fault: the schedule still saves, and nothing pauses it.
      const [sharedConnection] = await shared!.admin<Array<{ id: string }>>`
      insert into subscription_connections
        (account_id, provider, kind, ownership, scope_kind, credential_encrypted,
          provider_account_id, label, status, provider_state)
      values (${grant.accountId}, ${provider}, 'subscription', 'shared', 'organization',
        ${encryptEnvironmentValue(Buffer.alloc(32, 41), "scheduled-shared-credential")},
        ${`shared-${suffix}`}, 'Shared', 'active', ${shared!.admin.json(providerState as never)})
      returning id`;
      for (const [status, allocatorEnabled] of [
        ["needs_relogin", true],
        ["error", true],
        ["active", false],
      ] as const) {
        await shared!.admin`update subscription_connections
        set status = ${status}, allocator_enabled = ${allocatorEnabled}
        where id = ${sharedConnection!.id}`;
        expect(await turnOn()).toMatchObject({ status: "active" });
        // Only a refusal that isn't retryable pauses a schedule.
        await dispatch(before.id);
        const refusal = (await latestRun(before.id)).admissionRefusal;
        expect(refusal?.reason).not.toBe("scheduled_model_unavailable");
        expect(refusal?.retryable ?? true).toBe(true);
      }
      // One that may not serve the model doesn't count.
      await shared!.admin.begin(async (tx) => {
        await tx`set local session_replication_role = replica`;
        await tx`update subscription_connections
        set status = 'active', allocator_enabled = true, allowed_model_ids = ${["codex/gpt-6-luna"]}
        where id = ${sharedConnection!.id}`;
      });
      await expect(turnOn()).rejects.toMatchObject({ status: 422 });
    },
    60_000,
  );

  test("orders fresh occurrence admission before the task row behind a queued retirement", async () => {
    if (!available) return;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `scheduled-model-lock-order-account-${crypto.randomUUID()}`,
      accountName: "Scheduled model lock order account",
      workspaceExternalSource: "test",
      workspaceExternalId: `scheduled-model-lock-order-workspace-${crypto.randomUUID()}`,
      workspaceName: "Scheduled model lock order workspace",
      subjectId: "user:scheduled-model-lock-order-owner",
    });
    const grant = access.workspaceGrants[0]!;
    const [personal] = await shared!
      .admin`insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal model fixture') returning id`;
    await shared!
      .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${grant.accountId}, ${grant.subjectId}, 'active', ${personal!.id})`;
    const upstreamModelId = `race/scheduled-lock-order-${crypto.randomUUID()}`;
    const productModelId = `workspace-gateway/${upstreamModelId}`;
    const customModel = await createWorkspaceGatewayCustomModel(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      upstreamModelId,
      operationId: crypto.randomUUID(),
      requestHash: "6".repeat(64),
      createdBySubjectId: grant.subjectId,
    });
    if (!customModel) throw new Error("custom model create unexpectedly conflicted");
    const task = await createScheduledTask(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      name: "Custom-model lock-order occurrence",
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `scheduled-model-lock-order-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: {
        prompt: "Run only while the selected custom model remains active",
        model: productModelId,
        resources: [],
        tools: [],
        metadata: {},
      },
      metadata: {},
    });

    let releaseUpdate!: () => void;
    const updateRelease = new Promise<void>((resolve) => {
      releaseUpdate = resolve;
    });
    let markUpdateReady!: () => void;
    const updateReady = new Promise<void>((resolve) => {
      markUpdateReady = resolve;
    });
    let updateBackendPid: number | null = null;
    const updatePromise = updateScheduledTask(client.db, grant.workspaceId, task.id, {
      name: "Custom-model lock-order occurrence updated",
      beforeUpdateCommit: async (tx) => {
        const active = await lockActiveWorkspaceGatewayCustomModelForAdmission(tx, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          upstreamModelId,
        });
        if (!active) throw new Error("custom model disappeared before the lock-order fixture");
        const rows = await tx.execute(sql<{ pid: number }>`select pg_backend_pid()::int as pid`);
        updateBackendPid = rows[0]?.pid ?? null;
        if (!updateBackendPid) throw new Error("task updater has no backend pid");
        markUpdateReady();
        await updateRelease;
      },
    });

    try {
      await updateReady;
      const blockerPid = updateBackendPid;
      if (!blockerPid) throw new Error("task updater did not expose its backend pid");

      const retirementPromise = deleteWorkspaceGatewayCustomModel(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        customModelId: customModel.id,
        expectedVersion: customModel.version,
        operationId: crypto.randomUUID(),
        requestHash: "7".repeat(64),
      });
      const retirementBackendPid = await waitForBackendBlockedBy(
        blockerPid,
        "queued custom-model retirement",
      );

      const dispatchPromise = activities().dispatchScheduledTaskRun({
        workspaceId: grant.workspaceId,
        taskId: task.id,
        triggerType: "scheduled",
        producerKey: `scheduled-model-lock-order-${crypto.randomUUID()}`,
      });
      await waitForBackendBlockedBy(
        retirementBackendPid,
        "fresh scheduled occurrence behind queued custom-model retirement",
      );

      releaseUpdate();
      const [updated, retired, dispatch] = await Promise.all([
        updatePromise,
        retirementPromise,
        dispatchPromise,
      ]);
      expect(updated.name).toBe("Custom-model lock-order occurrence updated");
      expect(retired).toMatchObject({ outcome: "success" });
      expect(dispatch).toMatchObject({
        action: "blocked",
        reason: "scheduled_model_unavailable",
      });
      const runs = await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 10);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({
        admissionRefusal: { reason: "scheduled_model_unavailable" },
      });
      expect(await listSessions(client.db, grant.workspaceId, 10)).toHaveLength(0);
    } finally {
      releaseUpdate();
      await updatePromise.catch(() => undefined);
    }
  }, 60_000);

  test("replays an overlapping producer accepted before retirement wins", async () => {
    if (!available) return;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `scheduled-model-overlap-account-${crypto.randomUUID()}`,
      accountName: "Scheduled model overlap account",
      workspaceExternalSource: "test",
      workspaceExternalId: `scheduled-model-overlap-workspace-${crypto.randomUUID()}`,
      workspaceName: "Scheduled model overlap workspace",
      subjectId: "user:scheduled-model-overlap-owner",
    });
    const grant = access.workspaceGrants[0]!;
    const [personal] = await shared!
      .admin`insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal model fixture') returning id`;
    await shared!
      .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${grant.accountId}, ${grant.subjectId}, 'active', ${personal!.id})`;
    const upstreamModelId = `race/scheduled-overlap-${crypto.randomUUID()}`;
    const productModelId = `workspace-gateway/${upstreamModelId}`;
    const customModel = await createWorkspaceGatewayCustomModel(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      upstreamModelId,
      operationId: crypto.randomUUID(),
      requestHash: "8".repeat(64),
      createdBySubjectId: grant.subjectId,
    });
    if (!customModel) throw new Error("custom model create unexpectedly conflicted");
    const task = await createScheduledTask(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      name: "Overlapping producer replay",
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `scheduled-model-overlap-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: {
        prompt: "Replay the winner when retirement overtakes an overlapping retry",
        model: productModelId,
        resources: [],
        tools: [],
        metadata: {},
      },
      metadata: {},
    });
    const producerKey = `scheduled-model-overlap-race-${crypto.randomUUID()}`;
    const scheduledActivities = activities();
    let winnerPromise: ReturnType<typeof scheduledActivities.dispatchScheduledTaskRun> | null =
      null;
    let retirementPromise: ReturnType<typeof deleteWorkspaceGatewayCustomModel> | null = null;
    let retryPromise: ReturnType<typeof scheduledActivities.dispatchScheduledTaskRun> | null = null;

    await shared!.admin.begin(async (taskBarrier) => {
      const [backend] = await taskBarrier<Array<{ pid: number }>>`
        select pg_backend_pid()::int as pid
      `;
      if (!backend) throw new Error("task-row barrier has no backend pid");
      await taskBarrier`
        select 1 from scheduled_tasks where id = ${task.id}::uuid for update
      `;

      winnerPromise = scheduledActivities.dispatchScheduledTaskRun({
        workspaceId: grant.workspaceId,
        taskId: task.id,
        triggerType: "scheduled",
        producerKey,
      });
      const winnerBackendPid = await waitForBackendBlockedBy(
        backend.pid,
        "producer winner behind the task-row barrier",
      );
      retirementPromise = deleteWorkspaceGatewayCustomModel(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        customModelId: customModel.id,
        expectedVersion: customModel.version,
        operationId: crypto.randomUUID(),
        requestHash: "9".repeat(64),
      });
      const retirementBackendPid = await waitForBackendBlockedBy(
        winnerBackendPid,
        "queued custom-model retirement behind producer winner",
      );
      retryPromise = scheduledActivities.dispatchScheduledTaskRun({
        workspaceId: grant.workspaceId,
        taskId: task.id,
        triggerType: "scheduled",
        producerKey,
      });
      await waitForBackendBlockedBy(
        retirementBackendPid,
        "overlapping producer retry behind queued retirement",
      );
    });

    if (!winnerPromise || !retirementPromise || !retryPromise) {
      throw new Error("overlapping scheduled producer race was not fully started");
    }
    const [winner, retired, replay] = await Promise.all([
      winnerPromise,
      retirementPromise,
      retryPromise,
    ]);
    expect(retired).toMatchObject({ outcome: "success" });
    // Admission commits before idempotent session creation. Either overlapping
    // caller may create the session; the other must signal that same session.
    expect(["start", "signal"]).toContain(winner.action);
    if (winner.action !== "start" && winner.action !== "signal") {
      throw new Error("producer winner did not converge on the accepted session");
    }
    expect(["start", "signal"]).toContain(replay.action);
    if (replay.action !== "start" && replay.action !== "signal") {
      throw new Error("producer replay did not converge on the accepted session");
    }
    expect([winner.action, replay.action]).toContain("start");
    expect(replay.sessionId).toBe(winner.sessionId);
    expect(replay.triggerEventId).toBe(winner.triggerEventId);
    const persistedRun = await getScheduledTaskRunByProducerKey(client.db, {
      workspaceId: grant.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey,
    });
    expect(persistedRun).not.toBeNull();
    expect(persistedRun?.sessionId).toBe(winner.sessionId);
    expect(persistedRun?.triggerEventId).toBe(winner.triggerEventId);
    expect(await listSessions(client.db, grant.workspaceId, 10)).toHaveLength(1);
  }, 60_000);

  test("replays an accepted generated-session occurrence after custom-model retirement", async () => {
    if (!available) return;
    const access = await bootstrapWorkspace(client.db, {
      accountExternalSource: "test",
      accountExternalId: `scheduled-model-replay-account-${crypto.randomUUID()}`,
      accountName: "Scheduled model replay account",
      workspaceExternalSource: "test",
      workspaceExternalId: `scheduled-model-replay-workspace-${crypto.randomUUID()}`,
      workspaceName: "Scheduled model replay workspace",
      subjectId: "user:scheduled-model-replay-owner",
    });
    const grant = access.workspaceGrants[0]!;
    const [personal] = await shared!
      .admin`insert into workspaces (account_id, name) values (${grant.accountId}, 'Personal model fixture') returning id`;
    await shared!
      .admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${grant.accountId}, ${grant.subjectId}, 'active', ${personal!.id})`;
    const upstreamModelId = `race/scheduled-replay-${crypto.randomUUID()}`;
    const productModelId = `workspace-gateway/${upstreamModelId}`;
    const customModel = await createWorkspaceGatewayCustomModel(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      upstreamModelId,
      operationId: crypto.randomUUID(),
      requestHash: "4".repeat(64),
      createdBySubjectId: grant.subjectId,
    });
    if (!customModel) throw new Error("custom model create unexpectedly conflicted");
    const task = await createScheduledTask(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      createdBy: { kind: "subject", subjectId: grant.subjectId },
      name: "Accepted custom-model occurrence replay",
      status: "active",
      schedule: { type: "manual" },
      temporalScheduleId: `scheduled-model-replay-${crypto.randomUUID()}`,
      runMode: "new_session_per_run",
      overlapPolicy: "allow_concurrent",
      agentConfig: {
        prompt: "Replay the already accepted occurrence",
        model: productModelId,
        resources: [],
        tools: [],
        metadata: {},
      },
      metadata: {},
    });
    const producerKey = `scheduled-model-replay-${crypto.randomUUID()}`;
    const scheduledActivities = activities();
    const first = await scheduledActivities.dispatchScheduledTaskRun({
      workspaceId: grant.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey,
    });
    expect(first.action).toBe("start");
    if (first.action !== "start") throw new Error("fresh scheduled occurrence was not accepted");

    expect(
      await deleteWorkspaceGatewayCustomModel(client.db, {
        accountId: grant.accountId,
        workspaceId: grant.workspaceId,
        customModelId: customModel.id,
        expectedVersion: customModel.version,
        operationId: crypto.randomUUID(),
        requestHash: "5".repeat(64),
      }),
    ).toMatchObject({ outcome: "success" });

    const replay = await scheduledActivities.dispatchScheduledTaskRun({
      workspaceId: grant.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey,
    });
    expect(replay).toMatchObject({
      action: "start",
      sessionId: first.sessionId,
      triggerEventId: first.triggerEventId,
    });
    expect(await listScheduledTaskRuns(client.db, grant.workspaceId, task.id, 10)).toHaveLength(1);
  }, 60_000);
});
