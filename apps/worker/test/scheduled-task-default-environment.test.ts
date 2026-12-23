import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { CreateScheduledTaskRequest, type AccessGrant, type Permission } from "@opengeni/contracts";
import { createValidatedScheduledTask } from "@opengeni/core";
import {
  createDb,
  createRig,
  createSession,
  getScheduledTask,
  getScheduledTaskRunAcceptedExecution,
  getPersonalGitHubRepositorySelectionState,
  listScheduledTaskRuns,
  persistProviderOAuthConnection,
  replacePersonalGitHubRepositorySelections,
  requireSession,
  setWorkspaceDefaultRig,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import { createScheduledTaskActivities } from "../src/activities/scheduled-tasks/activities";
import type { ActivityServices } from "../src/activities/types";

// A scheduled task resolves an omitted Sandbox Environment once, at creation,
// the same way session create does, and every generated session rides the
// environment frozen on the task. Real PostgreSQL: creation goes through the
// validated task writer and dispatch through the worker activity.

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;

const settings = testSettings({
  sandboxBackend: "none",
  environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
});

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("worker-scheduled-default-environment");
  if (!shared) {
    available = false;
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") {
      throw new Error("Scheduled task environment verification requires PostgreSQL");
    }
    console.warn("[worker-scheduled-default-environment] PostgreSQL unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
});

async function workspaceFixture() {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('scheduled default environment') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${account!.id}, 'scheduled default environment') returning id`;
  await admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const fixture = {
    accountId: account!.id,
    workspaceId: workspace!.id,
    subjectId: `subject-${crypto.randomUUID()}`,
  };
  await admin`
    insert into organization_memberships (
      account_id, subject_id, status, personal_workspace_id
    ) values (
      ${fixture.accountId}, ${fixture.subjectId}, 'active', ${fixture.workspaceId}
    )`;
  await admin`insert into workspace_memberships (account_id, workspace_id, subject_id)
    values (${fixture.accountId}, ${fixture.workspaceId}, ${fixture.subjectId})`;
  return fixture;
}

type Workspace = Awaited<ReturnType<typeof workspaceFixture>>;

function grantFor(
  workspace: Workspace,
  permissions: Permission[] = ["workspace:admin"],
): AccessGrant {
  return { ...workspace, principalKind: "human_session", permissions } as AccessGrant;
}

async function seedRig(workspace: Workspace, name: string) {
  return await createRig(client.db, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    name,
    createdBy: "user:test",
    initialVersion: { changelog: "v1" },
  });
}

async function createTask(
  workspace: Workspace,
  extra: Record<string, unknown> = {},
  grant: AccessGrant = grantFor(workspace),
) {
  return await createValidatedScheduledTask({
    settings,
    db: client.db,
    objectStorage: null,
    grant,
    toolsProvided: true,
    payload: CreateScheduledTaskRequest.parse({
      name: `environment ${crypto.randomUUID()}`,
      schedule: { type: "manual" },
      agentConfig: { prompt: "report on the environment", tools: [] },
      ...extra,
    }),
  });
}

function activities(overrides: Partial<import("@opengeni/config").Settings> = {}) {
  return createScheduledTaskActivities(
    async () =>
      ({
        settings: testSettings({
          databaseUrl: shared!.appUrl,
          sandboxBackend: "none",
          ...overrides,
        }),
        db: client.db,
        bus: new MemoryEventBus(),
      }) as unknown as ActivityServices,
  );
}

describe("scheduled task default Sandbox Environment", () => {
  test("target chat and occurrence repositories both enter frozen account authority at admission", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    await admin`update workspace_memberships set permissions = '["workspace:admin"]'::jsonb
      where workspace_id = ${workspace.workspaceId} and subject_id = ${workspace.subjectId}`;
    const credentialBindingId = crypto.randomUUID();
    const login = crypto.randomUUID();
    const now = new Date().toISOString();
    const connection = await persistProviderOAuthConnection(client.db, {
      ...workspace,
      visibleToSubjectId: workspace.subjectId,
      providerDomain: "github.com",
      kind: "oauth2",
      status: "active",
      credentialEncrypted: "synthetic-credential-never-resolved",
      grantedScopes: ["repo"],
      expiresAt: null,
      metadata: {
        credentialRole: "opengeni_github_personal",
        providerFamily: "github",
        providerPrincipalId: "123456789",
        githubUserId: "123456789",
        githubLogin: login,
        oauthEnvironment: "test",
        oauthClientMarker: "a".repeat(32),
        credentialBindingId,
        connectedAt: now,
        lastVerifiedAt: now,
      },
      createdBySubjectId: workspace.subjectId,
      updatedBySubjectId: workspace.subjectId,
      credentialRole: "opengeni_github_personal",
      providerFamily: "github",
      providerPrincipalId: "123456789",
      requireLiveUserAuthority: true,
      requiredLiveUserPermission: "connections:write",
      exclusiveProviderPrincipalPerOwner: true,
    });
    if (!connection) throw new Error("synthetic personal connection was not created");
    const initialSelection = await getPersonalGitHubRepositorySelectionState(client.db, {
      accountId: workspace.accountId,
      originWorkspaceId: workspace.workspaceId,
      subjectId: workspace.subjectId,
      connectionId: connection.id,
    });
    if (!initialSelection) throw new Error("synthetic repository selection is unavailable");
    const repositories = ["10001", "10002"].map((repositoryId, index) => ({
      repositoryId,
      fullName: `${login}/repository-${index}`,
      canonicalUrl: `https://github.com/${login}/repository-${index}`,
      defaultBranch: "main",
      visibility: "private" as const,
      private: true,
      archived: false,
      disabled: false,
      permissions: { pull: true, push: false, admin: false, maintain: false, triage: false },
      selectedAccess: "read" as const,
      lastVerifiedAt: now,
    }));
    await replacePersonalGitHubRepositorySelections(client.db, {
      accountId: workspace.accountId,
      originWorkspaceId: workspace.workspaceId,
      subjectId: workspace.subjectId,
      connectionId: connection.id,
      expectedConnectionAuthorityGeneration: initialSelection.connectionAuthorityGeneration,
      expectedSelectionGeneration: 0,
      idempotencyKey: crypto.randomUUID(),
      repositories,
    });
    const resources = repositories.map((repository) => ({
      kind: "repository" as const,
      uri: repository.canonicalUrl,
      ref: "main",
      mountPath: `repos/${repository.repositoryId}`,
      provider: "github" as const,
      connectionType: "github_personal" as const,
      credentialBindingId,
      repositoryId: repository.repositoryId,
      access: "read" as const,
    }));
    const session = await createSession(client.db, {
      ...workspace,
      initialMessage: "Review repositories",
      resources: [resources[0]!],
      tools: [],
      metadata: {},
      createdBy: { kind: "subject", subjectId: workspace.subjectId },
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
    });
    const task = await createValidatedScheduledTask({
      settings: { ...settings, githubPersonalOauthEnabled: true },
      db: client.db,
      objectStorage: null,
      grant: grantFor(workspace),
      toolsProvided: true,
      payload: CreateScheduledTaskRequest.parse({
        name: "Review both repositories",
        schedule: { type: "manual" },
        runMode: "existing_session",
        targetSessionId: session.id,
        agentConfig: { prompt: "Compare both repositories", resources, tools: [] },
      }),
    });
    const dispatched = await activities({
      githubPersonalOauthEnabled: true,
    }).dispatchScheduledTaskRun({
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey: `repository-union-${crypto.randomUUID()}`,
    });
    expect(dispatched.action).toBe("signal");
    const [run] = await listScheduledTaskRuns(client.db, workspace.workspaceId, task.id);
    expect(run?.status).toBe("dispatched");
    const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
      workspaceId: workspace.workspaceId,
      runId: run!.id,
    });
    if (!accepted) throw new Error("scheduled occurrence authority was not captured");
    const authority = accepted.personalConnectionDelegations.find(
      (item) => item.connectionType === "github_personal",
    );
    expect(
      authority?.personalGitHubRepositorySelection?.repositories.map(
        (repository) => repository.repositoryId,
      ),
    ).toEqual(["10001", "10002"]);
    expect((await requireSession(client.db, workspace.workspaceId, session.id)).resources).toEqual(
      session.resources,
    );
    expect(
      (await getScheduledTask(client.db, workspace.workspaceId, task.id))?.agentConfig.resources,
    ).toEqual(resources);

    // Each run re-resolves the owner's Your GitHub choice: once a repository
    // leaves their chosen list, later runs stop instead of running as anyone else.
    const current = await getPersonalGitHubRepositorySelectionState(client.db, {
      accountId: workspace.accountId,
      originWorkspaceId: workspace.workspaceId,
      subjectId: workspace.subjectId,
      connectionId: connection.id,
    });
    if (!current) throw new Error("synthetic repository selection is unavailable");
    await replacePersonalGitHubRepositorySelections(client.db, {
      accountId: workspace.accountId,
      originWorkspaceId: workspace.workspaceId,
      subjectId: workspace.subjectId,
      connectionId: connection.id,
      expectedConnectionAuthorityGeneration: current.connectionAuthorityGeneration,
      expectedSelectionGeneration: current.selectionGeneration,
      idempotencyKey: crypto.randomUUID(),
      repositories: [repositories[0]!],
    });
    const later = await activities({ githubPersonalOauthEnabled: true })
      .dispatchScheduledTaskRun({
        workspaceId: workspace.workspaceId,
        taskId: task.id,
        triggerType: "scheduled",
        producerKey: `repository-removed-${crypto.randomUUID()}`,
      })
      .catch((error: unknown) => {
        expect(String(error)).toContain("outside the selected authority");
        return { action: "refused" as const };
      });
    expect(later.action).not.toBe("signal");
    const runs = await listScheduledTaskRuns(client.db, workspace.workspaceId, task.id);
    expect(runs.filter((item) => item.status === "dispatched").map((item) => item.id)).toEqual([
      run!.id,
    ]);
  }, 60_000);

  test("an omitted environment freezes the workspace default at creation and every run rides it", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const workspaceDefault = await seedRig(workspace, "analytics");
    await setWorkspaceDefaultRig(client.db, workspace.workspaceId, workspaceDefault.id);

    const task = await createTask(workspace);
    expect(task.rigId).toBe(workspaceDefault.id);

    // Changing the workspace default later does not move an existing task.
    const laterDefault = await seedRig(workspace, "later default");
    await setWorkspaceDefaultRig(client.db, workspace.workspaceId, laterDefault.id);
    expect((await getScheduledTask(client.db, workspace.workspaceId, task.id))?.rigId).toBe(
      workspaceDefault.id,
    );

    const dispatched = await activities().dispatchScheduledTaskRun({
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      triggerType: "scheduled",
      producerKey: `default-environment-${crypto.randomUUID()}`,
    });
    expect(dispatched.action).toBe("start");
    if (dispatched.action !== "start") return;
    const session = await requireSession(client.db, workspace.workspaceId, dispatched.sessionId);
    // The generated session carries the environment frozen on the task.
    expect(session.rigId).toBe(workspaceDefault.id);
    expect(session.rigVersionId).toBe(workspaceDefault.activeVersion!.id);
  }, 60_000);

  test("explicit choices win, and no default or a stale default means none", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    expect((await createTask(workspace)).rigId).toBeNull();

    const workspaceDefault = await seedRig(workspace, "default");
    const other = await seedRig(workspace, "other");
    await setWorkspaceDefaultRig(client.db, workspace.workspaceId, workspaceDefault.id);
    expect((await createTask(workspace, { rigId: other.id })).rigId).toBe(other.id);
    expect((await createTask(workspace, { rigId: null })).rigId).toBeNull();

    // A default with no active version degrades to none, as for sessions.
    await admin`update rig_versions set active = false where rig_id = ${workspaceDefault.id}`;
    expect((await createTask(workspace)).rigId).toBeNull();
  }, 60_000);

  test("an existing-session task inherits its target environment without duplicating its binding", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const workspaceDefault = await seedRig(workspace, "default");
    const targetEnvironment = await seedRig(workspace, "target");
    await setWorkspaceDefaultRig(client.db, workspace.workspaceId, workspaceDefault.id);
    const target = await createSession(client.db, {
      ...workspace,
      initialMessage: "long-running target",
      resources: [],
      metadata: {},
      model: "scripted-model",
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      rigId: targetEnvironment.id,
      rigVersionId: targetEnvironment.activeVersion!.id,
    });

    const task = await createTask(workspace, {
      runMode: "existing_session",
      targetSessionId: target.id,
    });
    expect(task.rigId).toBeNull();
    const producerKey = `existing-message-${crypto.randomUUID()}`;
    const input = {
      workspaceId: workspace.workspaceId,
      taskId: task.id,
      triggerType: "scheduled" as const,
      producerKey,
    };
    const dispatched = await activities().dispatchScheduledTaskRun(input);
    expect(dispatched.action).toBe("signal");
    if (dispatched.action !== "signal") throw new Error("Existing-chat dispatch refused");
    expect(dispatched.sessionId).toBe(target.id);
    const [run] = await listScheduledTaskRuns(client.db, workspace.workspaceId, task.id, 10);
    const accepted = await getScheduledTaskRunAcceptedExecution(client.db, {
      workspaceId: workspace.workspaceId,
      runId: run!.id,
    });
    expect(accepted?.targetSessionExecution?.model).toBe(target.model);
    expect((await requireSession(client.db, workspace.workspaceId, target.id)).rigId).toBe(
      targetEnvironment.id,
    );
    // Redelivery recovers the same occurrence without comparing the target's
    // attachments to the intentionally empty task defaults.
    const recovered = await activities().dispatchScheduledTaskRun(input);
    expect(["signal", "already_dispatched"]).toContain(recovered.action);
    expect(await listScheduledTaskRuns(client.db, workspace.workspaceId, task.id, 10)).toHaveLength(
      1,
    );
    // An explicit mismatch is still refused.
    await expect(
      createTask(workspace, {
        runMode: "existing_session",
        targetSessionId: target.id,
        rigId: workspaceDefault.id,
      }),
    ).rejects.toMatchObject({ status: 422 });
  }, 60_000);
});
