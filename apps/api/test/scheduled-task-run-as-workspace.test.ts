/**
 * Runs as: The workspace (docs/scheduled-task-access.md, Who owns a
 * schedule). A signed-in person makes a schedule nobody owns; its creator is
 * a service subject of the task's own, so no run can reach that person's own
 * authority, and it keeps no more Opengeni permissions than they hold.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Settings } from "@opengeni/config";
import {
  CreateScheduledTaskRequest,
  DEFAULT_FIRST_PARTY_MCP_PERMISSIONS,
  UpdateScheduledTaskRequest,
  type AccessGrant,
  type Permission,
  type ScheduledTask,
} from "@opengeni/contracts";
import {
  createValidatedScheduledTask,
  scheduledTaskTogglesAsAdmin,
  triggerScheduledTaskForGrant,
  updateScheduledTaskForApi,
  validatedScheduledTaskUpdate,
  type AccessGrantAuthorization,
  type ApiRouteDeps,
  type SessionWorkflowClient,
} from "@opengeni/core";
import {
  claimSessionWorkForAttempt,
  createDb,
  createOrganizationApiKey,
  createSession,
  getScheduledTaskCreatorPolicy,
  getScheduledTaskPersonalResourceAuthoritySubject,
  getScheduledTaskRevisionAuthoritySubject,
  initializeSessionStartAtomically,
  setMemberAllowance,
  setWorkspaceAllowance,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import postgres from "postgres";
import { registerScheduledTaskRoutes } from "../src/routes/scheduled-tasks";

let available = true;
let shared: SharedTestDatabase | null = null;
let admin: postgres.Sql;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-scheduled-task-run-as-workspace");
  if (!shared) {
    available = false;
    console.warn("[scheduled-task-run-as-workspace] PostgreSQL unavailable, skipping");
    return;
  }
  admin = shared.admin;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

class FakeWorkflowClient implements SessionWorkflowClient {
  async signalUserMessage(): Promise<void> {}
  async wakeSessionWorkflow(): Promise<void> {}
  async requestSessionWorkflowWakeDispatch(): Promise<void> {}
  async signalApprovalDecision(): Promise<void> {}
  async signalSessionControl(): Promise<void> {}
  async syncScheduledTask(): Promise<void> {}
  async deleteScheduledTaskSchedule(): Promise<void> {}
  async triggerScheduledTask(): Promise<void> {}
  async startRigVerification(): Promise<void> {}
}

function settings(overrides: Partial<Settings> = {}): Settings {
  return testSettings({ sandboxBackend: "none", ...overrides });
}

async function workspaceFixture() {
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values ('runs as workspace') returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, 'Team') returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  const person = `user:person-${crypto.randomUUID()}`;
  const member = `user:member-${crypto.randomUUID()}`;
  const personalWorkspaceIds: string[] = [];
  for (const subject of [person, member]) {
    const [personal] = await admin<{ id: string }[]>`
      insert into workspaces (account_id, name)
      values (${account!.id}, ${`Personal ${subject}`}) returning id`;
    await admin`insert into workspace_inference_controls (workspace_id, account_id)
      values (${personal!.id}, ${account!.id})`;
    personalWorkspaceIds.push(personal!.id);
    await admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
      values (${account!.id}, ${subject}, 'active', ${personal!.id})`;
    await admin`insert into workspace_memberships (account_id, workspace_id, subject_id)
      values (${account!.id}, ${workspace!.id}, ${subject})`;
  }
  return {
    accountId: account!.id,
    workspaceId: workspace!.id,
    person,
    member,
    personPersonalWorkspaceId: personalWorkspaceIds[0]!,
  };
}

type Fixture = Awaited<ReturnType<typeof workspaceFixture>>;

// A member's usual grant: fewer Opengeni permissions than a schedule's runs
// get by default.
const MEMBER_PERMISSIONS: Permission[] = [
  "workspace:read",
  "scheduled_tasks:manage",
  "scheduled_tasks:run",
  "sessions:read",
  "sessions:create",
  "files:read",
];

function signedIn(
  workspace: Fixture,
  subjectId: string,
  overrides: Partial<AccessGrantAuthorization> = {},
  grantOverrides: Partial<AccessGrant> = {},
): AccessGrantAuthorization {
  return {
    grant: {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      subjectId,
      subjectLabel: "Ada Berg",
      principalKind: "human_session",
      permissions: MEMBER_PERMISSIONS,
      metadata: {},
      ...grantOverrides,
    },
    accountGrant: null,
    authenticatedSubjectId: subjectId,
    contextIntegrity: true,
    canonicalManagedHumanSession: true,
    canonicalLocalHumanSession: false,
    ...overrides,
  };
}

function request(extra: Record<string, unknown> = {}, agentConfig: Record<string, unknown> = {}) {
  return CreateScheduledTaskRequest.parse({
    name: "AWS Dev Watch",
    schedule: { type: "interval", everySeconds: 3_600 },
    runMode: "new_session_per_run",
    agentConfig: { prompt: "Check the dev account", ...agentConfig },
    runAs: "workspace",
    ...extra,
  });
}

/** The grant a person's agent calls with: it names the worker, not the person. */
async function agentOf(workspace: Fixture, subjectId: string): Promise<AccessGrantAuthorization> {
  const session = await createSession(client.db, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    initialMessage: "Look after the team's automations",
    resources: [],
    tools: [],
    metadata: {},
    model: settings().openaiModel,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    firstPartyMcpPermissions: MEMBER_PERMISSIONS,
    createdBy: { kind: "subject", subjectId, label: subjectId },
    createdByContext: {},
  });
  const started = await initializeSessionStartAtomically(client.db, {
    accountId: workspace.accountId,
    workspaceId: workspace.workspaceId,
    sessionId: session.id,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  if (!started.turn) throw new Error("test session did not create an initial turn");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, workspace.workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("test attempt was not claimed");
  return signedIn(
    workspace,
    "worker:first-party-mcp",
    { canonicalManagedHumanSession: false },
    {
      subjectLabel: "Opengeni worker",
      principalKind: "agent_attempt",
      metadata: {
        sessionId: session.id,
        turnId: claimed.turn.id,
        attemptId,
        executionGeneration: claimed.turn.executionGeneration,
      },
    },
  );
}

function create(authorization: AccessGrantAuthorization, payload: CreateScheduledTaskRequest) {
  return createValidatedScheduledTask({
    settings: settings(),
    db: client.db,
    objectStorage: null,
    grant: authorization.grant,
    authorization,
    toolsProvided: false,
    payload,
  });
}

async function expectHttpError(work: Promise<unknown>, status: number, message: string) {
  let caught: unknown;
  try {
    await work;
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(HTTPException);
  expect((caught as HTTPException).status as number).toBe(status);
  expect((caught as HTTPException).message).toContain(message);
}

describe("Runs as: The workspace", () => {
  test("a signed-in person makes a schedule nobody owns, under a creator that names nobody", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const authorization = signedIn(workspace, workspace.person);
    const task = await create(authorization, request());

    expect(task.ownerSubjectId).toBeNull();
    expect(task.visibility).toBe("workspace");
    // The creator is the task's own service subject, never the person, so no
    // fallback to the creator resolves their machines, rigs or accounts.
    expect(task.createdBy).toEqual({
      kind: "service",
      subjectId: `scheduled-task:${task.id}`,
      label: "Ada Berg",
    });
    expect(
      await getScheduledTaskRevisionAuthoritySubject(client.db, {
        accountId: task.accountId,
        workspaceId: task.workspaceId,
        taskId: task.id,
        taskAuthorityRevision: task.authorityRevision,
      }),
    ).toBeNull();

    // Who set it up is audited.
    const audits = await admin<{ subject_id: string; metadata: Record<string, unknown> }[]>`
      select subject_id, metadata from audit_events
      where target_id = ${task.id} and action = 'scheduled_task.created_as_workspace'`;
    expect(audits).toHaveLength(1);
    expect(audits[0]!.subject_id).toBe(workspace.person);
    expect(audits[0]!.metadata).toMatchObject({ runAs: "workspace" });

    // Least privilege: its runs keep only the Opengeni permissions the
    // person holds.
    const policy = await getScheduledTaskCreatorPolicy(client.db, workspace.workspaceId, task.id);
    const held = DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
      MEMBER_PERMISSIONS.includes(permission),
    );
    expect(policy?.firstPartyMcpPermissions).toEqual(held);
    for (const permission of policy?.firstPartyMcpPermissions ?? [])
      expect(MEMBER_PERMISSIONS).toContain(permission);

    // Without the choice nothing changes: the person owns it.
    const owned = await create(authorization, request({ runAs: undefined }));
    expect(owned.ownerSubjectId).toBe(workspace.person);
    expect(owned.createdBy?.subjectId).toBe(workspace.person);
    const creator = await create(authorization, request({ runAs: "creator" }));
    expect(creator.ownerSubjectId).toBe(workspace.person);
  }, 60_000);

  test("someone holding every default keeps following the defaults, like any ownerless schedule", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const authorization = signedIn(
      workspace,
      workspace.person,
      {},
      {
        permissions: [...new Set([...MEMBER_PERMISSIONS, ...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS])],
      },
    );
    const task = await create(authorization, request());
    expect(task.ownerSubjectId).toBeNull();
    const policy = await getScheduledTaskCreatorPolicy(client.db, workspace.workspaceId, task.id);
    expect(policy?.firstPartyMcpPermissions ?? null).toBeNull();
  }, 60_000);

  test("agents, delegated bearers and people without the permission can't choose it", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    // Not the canonical signed-in session (an agent attempt or a bearer token).
    await expectHttpError(
      create(
        signedIn(workspace, workspace.person, { canonicalManagedHumanSession: false }),
        request(),
      ),
      403,
      "Only a signed-in person can make a schedule run as the workspace",
    );
    await expectHttpError(
      create(
        signedIn(
          workspace,
          workspace.person,
          {},
          { permissions: MEMBER_PERMISSIONS.filter((p) => p !== "scheduled_tasks:manage") },
        ),
        request(),
      ),
      403,
      "permission to manage automations",
    );
    const rows = await admin<{ count: number }[]>`
      select count(*)::int as count from scheduled_tasks where workspace_id = ${workspace.workspaceId}`;
    expect(rows[0]!.count).toBe(0);

    // A delegated bearer's schedules are ownerless already, as a key's are:
    // the choice changes nothing and never records the person as creator.
    const delegated = await create(
      signedIn(workspace, workspace.person, {}, { metadata: { delegated: true } }),
      request(),
    );
    expect(delegated.ownerSubjectId).toBeNull();
    expect(delegated.createdBy?.kind).toBe("service");
    expect(delegated.createdBy?.subjectId).not.toStartWith("scheduled-task:");
  }, 60_000);

  test("options that need a person's own authority are refused with a reason", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const authorization = signedIn(workspace, workspace.person);
    await expectHttpError(
      create(authorization, request({ visibility: "private" })),
      422,
      "can't be Only me",
    );
    await expectHttpError(
      create(authorization, request({ creatorLocked: true })),
      422,
      "can't be locked to its creator",
    );
    await expectHttpError(
      create(
        authorization,
        request(
          {},
          {
            resources: [
              {
                kind: "repository",
                uri: "https://github.com/acme/app",
                ref: "main",
                provider: "github",
                connectionType: "github_personal",
                credentialBindingId: crypto.randomUUID(),
                repositoryId: "123456789",
                access: "read",
              },
            ],
          },
        ),
      ),
      422,
      "not Your GitHub",
    );
    await expectHttpError(
      create(authorization, request({}, { memoryScope: "user" })),
      422,
      "personal knowledge or memory",
    );
    await expectHttpError(
      create(authorization, request({ agentLearning: { scope: "personal", settings: {} } })),
      422,
      "personal knowledge or memory",
    );
    const rows = await admin<{ count: number }[]>`
      select count(*)::int as count from scheduled_tasks where workspace_id = ${workspace.workspaceId}`;
    expect(rows[0]!.count).toBe(0);
  }, 60_000);

  test("its runs never get more than the person: chosen tools and existing chats stay within", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const authorization = signedIn(workspace, workspace.person);
    const held = DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
      MEMBER_PERMISSIONS.includes(permission),
    );

    // Choosing tools without permissions still keeps the person's ceiling.
    const toolsOnly = await create(
      authorization,
      request({}, { firstPartyMcpTools: ["knowledge_search"] }),
    );
    const policy = await getScheduledTaskCreatorPolicy(
      client.db,
      workspace.workspaceId,
      toolsOnly.id,
    );
    expect(policy?.firstPartyMcpTools).toEqual(["knowledge_search"]);
    expect(policy?.firstPartyMcpPermissions).toEqual(held);

    // A run in an existing chat uses that chat's permissions, so a chat that
    // can do more than the person is refused; one within them is fine.
    // Posting into a chat needs sessions:control.
    const posterPermissions: Permission[] = [...MEMBER_PERMISSIONS, "sessions:control"];
    const poster = signedIn(workspace, workspace.person, {}, { permissions: posterPermissions });
    const posterHeld = DEFAULT_FIRST_PARTY_MCP_PERMISSIONS.filter((permission) =>
      posterPermissions.includes(permission),
    );
    const chat = async (firstPartyMcpPermissions: Permission[]) =>
      await createSession(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        initialMessage: "Team chat",
        resources: [],
        tools: [],
        metadata: {},
        model: settings().openaiModel,
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
        firstPartyMcpPermissions,
        createdBy: { kind: "subject", subjectId: workspace.person, label: "Ada Berg" },
        createdByContext: {},
      });
    const broad = await chat([...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS]);
    await expectHttpError(
      create(poster, request({ runMode: "existing_session", targetSessionId: broad.id })),
      422,
      "can't post into this chat",
    );
    const narrow = await chat(posterHeld);
    const posted = await create(
      poster,
      request({ runMode: "existing_session", targetSessionId: narrow.id }),
    );
    expect(posted.ownerSubjectId).toBeNull();
    expect(posted.targetSessionId).toBe(narrow.id);

    // Create checks the chat against the limit it stores, the one every run
    // is checked against, so a narrowed schedule can't be saved into a chat
    // it could never run in. (The API contract refuses this payload shape;
    // the domain check holds for any caller.)
    const narrowed = request({ runMode: "existing_session", targetSessionId: narrow.id });
    await expectHttpError(
      create(poster, {
        ...narrowed,
        agentConfig: {
          ...narrowed.agentConfig,
          firstPartyMcpPermissions: posterHeld.filter((permission) => permission !== "files:read"),
        },
      } as typeof narrowed),
      422,
      "can't post into this chat",
    );

    // Moving it to the broader chat later is refused the same way.
    await expectHttpError(
      validatedScheduledTaskUpdate({
        settings: settings(),
        db: client.db,
        objectStorage: null,
        grant: poster.grant,
        authorization: poster,
        existing: posted,
        toolsProvided: false,
        payload: UpdateScheduledTaskRequest.parse({ targetSessionId: broad.id }),
      }),
      422,
      "can't post into this chat",
    );
  }, 60_000);

  test("anyone who manages automations may change it; it can't gain personal options later", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const task = await create(signedIn(workspace, workspace.person), request());
    const member = signedIn(workspace, workspace.member);
    const update = (existing: ScheduledTask, payload: Record<string, unknown>) =>
      validatedScheduledTaskUpdate({
        settings: settings(),
        db: client.db,
        objectStorage: null,
        grant: member.grant,
        authorization: member,
        existing,
        toolsProvided: false,
        payload: UpdateScheduledTaskRequest.parse(payload),
      });
    const renamed = await updateScheduledTaskForApi(
      client.db,
      member.grant,
      task.id,
      await update(task, { name: "AWS Dev Watch (team)" }),
      null,
    );
    expect(renamed.name).toBe("AWS Dev Watch (team)");
    expect(renamed.ownerSubjectId).toBeNull();

    // Changing what it does keeps it runnable: the worker admits a run only
    // when the revision's authority matches the (absent) owner, so a person's
    // edit must not record that person as the schedule's authority.
    const reworded = await updateScheduledTaskForApi(
      client.db,
      member.grant,
      task.id,
      await update(renamed, {
        agentConfig: { ...renamed.agentConfig, prompt: "Check the dev and test accounts" },
      }),
      null,
    );
    expect(reworded.agentConfig.prompt).toBe("Check the dev and test accounts");
    expect(reworded.authorityRevision).toBeGreaterThan(renamed.authorityRevision);
    expect(reworded.ownerSubjectId).toBeNull();
    const creatorEdit = signedIn(workspace, workspace.person);
    const rewordedByCreator = await updateScheduledTaskForApi(
      client.db,
      creatorEdit.grant,
      task.id,
      await validatedScheduledTaskUpdate({
        settings: settings(),
        db: client.db,
        objectStorage: null,
        grant: creatorEdit.grant,
        authorization: creatorEdit,
        existing: reworded,
        toolsProvided: false,
        payload: UpdateScheduledTaskRequest.parse({
          agentConfig: { ...reworded.agentConfig, prompt: "Check every dev account" },
        }),
      }),
      null,
    );
    for (const edited of [reworded, rewordedByCreator]) {
      const revision = {
        accountId: edited.accountId,
        workspaceId: edited.workspaceId,
        taskId: edited.id,
        taskAuthorityRevision: edited.authorityRevision,
      };
      expect(await getScheduledTaskRevisionAuthoritySubject(client.db, revision)).toBeNull();
      expect(
        await getScheduledTaskPersonalResourceAuthoritySubject(client.db, revision),
      ).toBeNull();
    }
    expect(rewordedByCreator.ownerSubjectId).toBeNull();
    expect(rewordedByCreator.createdBy?.kind).toBe("service");

    await expectHttpError(
      update(rewordedByCreator, {
        agentConfig: { ...rewordedByCreator.agentConfig, memoryScope: "user" },
      }),
      422,
      "personal knowledge or memory",
    );
    await expectHttpError(
      update(rewordedByCreator, {
        agentLearning: {
          scope: "personal",
          settings: {},
          operationId: crypto.randomUUID(),
          expectedVersion: 0,
        },
      }),
      422,
      "personal knowledge or memory",
    );

    // Someone holding more set this one up: its runs keep every default
    // permission, so a member holding fewer can't change what it does, only
    // rename, pause or resume it.
    const fuller = await create(
      signedIn(
        workspace,
        workspace.person,
        {},
        {
          permissions: [
            ...new Set([...MEMBER_PERMISSIONS, ...DEFAULT_FIRST_PARTY_MCP_PERMISSIONS]),
          ],
        },
      ),
      request({ name: "Fuller" }),
    );
    await expectHttpError(
      update(fuller, { agentConfig: { ...fuller.agentConfig, prompt: "Read every secret" } }),
      403,
      "you don't have permission to",
    );
    const paused = await updateScheduledTaskForApi(
      client.db,
      member.grant,
      fuller.id,
      await update(fuller, { name: "Fuller (team)", status: "paused" }),
      null,
    );
    expect(paused.status).toBe("paused");
    const resumed = await updateScheduledTaskForApi(
      client.db,
      member.grant,
      fuller.id,
      await update(paused, { status: "active" }),
      null,
    );
    expect(resumed.status).toBe("active");
    expect(resumed.agentConfig.prompt).toBe(fuller.agentConfig.prompt);
  }, 60_000);

  test("not in a Personal workspace, nor for a member whose own allowance has a ceiling", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    await expectHttpError(
      create(
        signedIn(
          { ...workspace, workspaceId: workspace.personPersonalWorkspaceId },
          workspace.person,
        ),
        request(),
      ),
      422,
      "Personal workspace",
    );
    // Setting allowances takes an organization and workspace administrator.
    await admin`update organization_memberships set role = 'admin'
      where account_id = ${workspace.accountId} and subject_id = ${workspace.member}`;
    await admin`update workspace_memberships set role = 'admin'
      where workspace_id = ${workspace.workspaceId} and subject_id = ${workspace.member}`;
    const policy = {
      accountId: workspace.accountId,
      workspaceId: workspace.workspaceId,
      actorSubjectId: workspace.member,
    };
    await setWorkspaceAllowance(client.db, {
      ...policy,
      includedCredits: 100,
      period: "monthly",
      expectedVersion: 0,
    });
    await setMemberAllowance(client.db, {
      ...policy,
      subjectId: workspace.person,
      rule: { credits: 5 },
      expectedVersion: 0,
    });
    // Runs nobody owns count only against the workspace's allowance.
    await expectHttpError(
      create(signedIn(workspace, workspace.person), request()),
      422,
      "usage allowance",
    );
    // An admin can change their own allowance, so theirs doesn't stop them.
    const byAdmin = await create(
      signedIn(
        workspace,
        workspace.person,
        {},
        { permissions: [...MEMBER_PERMISSIONS, "workspace:admin"] },
      ),
      request(),
    );
    expect(byAdmin.ownerSubjectId).toBeNull();
    // A member without a ceiling of their own may.
    const byMember = await create(signedIn(workspace, workspace.member), request());
    expect(byMember.ownerSubjectId).toBeNull();

    // Nor can that member change, turn back on or run one someone else made;
    // renaming or pausing it drives no runs, so stays open to them.
    const capped = signedIn(workspace, workspace.person);
    const edit = (payload: Record<string, unknown>) =>
      validatedScheduledTaskUpdate({
        settings: settings(),
        db: client.db,
        objectStorage: null,
        grant: capped.grant,
        authorization: capped,
        existing: byMember,
        toolsProvided: false,
        payload: UpdateScheduledTaskRequest.parse(payload),
      });
    await expectHttpError(
      edit({ agentConfig: { ...byMember.agentConfig, prompt: "Spend more" } }),
      422,
      "can't change a schedule that runs as the workspace",
    );
    await expectHttpError(edit({ status: "active" }), 422, "usage allowance");
    await edit({ name: "AWS Dev Watch (renamed)" });
    await edit({ status: "paused" });
    const workflowClient = new FakeWorkflowClient();
    await expectHttpError(
      triggerScheduledTaskForGrant(client.db, capped.grant, workflowClient, {
        task: byMember,
        agentRunUsageIdempotencyKey: `run-now-${byMember.id}`,
        triggerWorkflowId: `run-now-${byMember.id}`,
        initiator: { kind: "subject", subjectId: workspace.person },
      }),
      422,
      "can't run a schedule that runs as the workspace",
    );

    // Their agent is held to their allowance too, though its grant names
    // the worker rather than them.
    const cappedAgent = await agentOf(workspace, workspace.person);
    await expectHttpError(
      triggerScheduledTaskForGrant(client.db, cappedAgent.grant, workflowClient, {
        task: byMember,
        agentRunUsageIdempotencyKey: `agent-run-now-${byMember.id}`,
        triggerWorkflowId: `agent-run-now-${byMember.id}`,
        initiator: { kind: "subject", subjectId: workspace.person },
      }),
      422,
      "can't run a schedule that runs as the workspace",
    );

    // An agent of someone without a ceiling may change it, and the schedule
    // stays under its own service subject, so its runs are still admitted.
    const memberAgent = await agentOf(workspace, workspace.member);
    const current = (await create(
      signedIn(workspace, workspace.member),
      request(),
    )) as ScheduledTask;
    const byAgent = await updateScheduledTaskForApi(
      client.db,
      memberAgent.grant,
      current.id,
      await validatedScheduledTaskUpdate({
        settings: settings(),
        db: client.db,
        objectStorage: null,
        grant: memberAgent.grant,
        authorization: memberAgent,
        existing: current,
        toolsProvided: false,
        payload: UpdateScheduledTaskRequest.parse({
          agentConfig: { ...current.agentConfig, prompt: "Check the staging account" },
        }),
      }),
      null,
    );
    expect(byAgent.agentConfig.prompt).toBe("Check the staging account");
    expect(byAgent.ownerSubjectId).toBeNull();
    expect(
      await getScheduledTaskRevisionAuthoritySubject(client.db, {
        accountId: byAgent.accountId,
        workspaceId: byAgent.workspaceId,
        taskId: byAgent.id,
        taskAuthorityRevision: byAgent.authorityRevision,
      }),
    ).toBeNull();
  }, 60_000);

  test("an organization key's schedule is ownerless already; the choice changes nothing", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const token = randomBytes(24).toString("hex");
    await createOrganizationApiKey(client.db, {
      accountId: workspace.accountId,
      name: "Ops key",
      prefix: "test",
      keyHash: createHash("sha256").update(token).digest("hex"),
      permissions: ["workspace:read", "scheduled_tasks:manage", "scheduled_tasks:run"],
    });
    const app = new Hono();
    app.onError((error, context) =>
      error instanceof HTTPException
        ? context.json({ message: error.message }, error.status as never)
        : context.json({ message: error.message }, 500),
    );
    registerScheduledTaskRoutes(app, {
      settings: settings({ productAccessMode: "managed" }),
      db: client.db,
      bus: new MemoryEventBus(),
      workflowClient: new FakeWorkflowClient(),
      objectStorage: null,
    } as unknown as ApiRouteDeps);
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    for (const runAs of [undefined, "workspace"]) {
      const response = await app.request(
        `/v1/workspaces/${workspace.workspaceId}/scheduled-tasks`,
        {
          method: "POST",
          headers,
          body: JSON.stringify({
            name: "Key digest",
            schedule: { type: "interval", everySeconds: 3_600 },
            runMode: "new_session_per_run",
            agentConfig: { prompt: "Summarize" },
            ...(runAs ? { runAs } : {}),
          }),
        },
      );
      expect(response.status).toBe(201);
      const created = (await response.json()) as ScheduledTask;
      expect(created.ownerSubjectId).toBeNull();
      expect(created.createdBy?.subjectId).not.toStartWith("scheduled-task:");
    }
  }, 60_000);

  test("an admin turning it off and on takes the ordinary edit, so each revision stays under the schedule", async () => {
    if (!available) return;
    const workspace = await workspaceFixture();
    const task = await create(signedIn(workspace, workspace.person), request());
    const adminPermissions: Permission[] = [...MEMBER_PERMISSIONS, "workspace:admin"];
    const workspaceAdmin = signedIn(
      workspace,
      workspace.member,
      {},
      { permissions: adminPermissions },
    );
    // Not the admin's status-only path, which keeps the revision (and so any
    // authority an older server recorded under a person) ...
    expect(scheduledTaskTogglesAsAdmin({ subjectId: workspace.member, admin: true }, task)).toBe(
      false,
    );
    // ... which stays for other schedules nobody owns, such as a key's.
    expect(
      scheduledTaskTogglesAsAdmin(
        { subjectId: workspace.member, admin: true },
        { ...task, createdBy: { kind: "service", subjectId: "api_key:ops" } },
      ),
    ).toBe(true);
    // The ordinary edit starts a new revision under the schedule's own
    // service authority, for an admin as for anyone who manages it.
    const toggle = async (existing: ScheduledTask, status: "paused" | "active") =>
      await updateScheduledTaskForApi(
        client.db,
        workspaceAdmin.grant,
        existing.id,
        await validatedScheduledTaskUpdate({
          settings: settings(),
          db: client.db,
          objectStorage: null,
          grant: workspaceAdmin.grant,
          authorization: workspaceAdmin,
          existing,
          toolsProvided: false,
          payload: UpdateScheduledTaskRequest.parse({ status }),
        }),
        null,
      );
    const paused = await toggle(task, "paused");
    const resumed = await toggle(paused, "active");
    expect(resumed.status).toBe("active");
    expect(resumed.authorityRevision).toBeGreaterThan(paused.authorityRevision);
    expect(paused.authorityRevision).toBeGreaterThan(task.authorityRevision);
    expect(
      await getScheduledTaskRevisionAuthoritySubject(client.db, {
        accountId: resumed.accountId,
        workspaceId: resumed.workspaceId,
        taskId: resumed.id,
        taskAuthorityRevision: resumed.authorityRevision,
      }),
    ).toBeNull();
  }, 60_000);
});
