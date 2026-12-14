import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Permission } from "@opengeni/contracts";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import {
  agentSetupAgentId,
  agentSetupCanUseRuleSets,
  agentSetupInstructions,
  agentSetupPreviewRules,
  agentSetupTriggerTaskId,
  agentTemplateByKey,
  type ApiRouteDeps,
} from "@opengeni/core";
import type { Settings } from "@opengeni/config";
import {
  createAgent,
  createDb,
  createSession,
  getSessionCanUseChain,
  withSessionRlsActorContext,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";

// Guided agent setup through the API (real PostgreSQL): the setup kept on
// its chat with a revision, changed only by the person who started it, and
// Turn on adding one agent and one trigger however often, and from however
// many views, it is pressed. Its chat's Can use floor comes from the chain.

const DELEGATION_SECRET = "agent-setups-api-test-secret";

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let app: ReturnType<typeof createApp>;
let settings: Settings;

type Workspace = { accountId: string; workspaceId: string };

const noop = async () => undefined;
/** Schedule syncs to fail (as Temporal rejecting a schedule) before the next one succeeds. */
let failingScheduleSyncs = 0;

async function freshWorkspace(name: string): Promise<Workspace> {
  const admin = shared!.admin;
  const [account] = await admin<{ id: string }[]>`
    insert into managed_accounts (name) values (${name}) returning id`;
  const [workspace] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name) values (${account!.id}, ${name}) returning id`;
  await admin`
    insert into workspace_inference_controls (workspace_id, account_id)
    values (${workspace!.id}, ${account!.id})`;
  return { accountId: account!.id, workspaceId: workspace!.id };
}

async function member(workspace: Workspace, subjectId: string): Promise<void> {
  const admin = shared!.admin;
  const [personal] = await admin<{ id: string }[]>`
    insert into workspaces (account_id, name)
    values (${workspace.accountId}, ${`Personal ${subjectId}`}) returning id`;
  await admin`insert into workspace_inference_controls (workspace_id, account_id)
    values (${personal!.id}, ${workspace.accountId})`;
  await admin`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id)
    values (${workspace.accountId}, ${subjectId}, 'active', ${personal!.id})`;
  await admin`insert into workspace_memberships (account_id, workspace_id, subject_id)
    values (${workspace.accountId}, ${workspace.workspaceId}, ${subjectId})`;
}

const PERSON: Permission[] = [
  "workspace:read",
  "sessions:create",
  "sessions:read",
  "scheduled_tasks:run",
  "scheduled_tasks:manage",
];

async function bearer(workspace: Workspace, subjectId: string): Promise<string> {
  const token = await signDelegatedAccessToken(DELEGATION_SECRET, {
    ...workspace,
    subjectId,
    subjectLabel: subjectId,
    permissions: PERSON,
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3_600,
  });
  return `Bearer ${token}`;
}

async function call(
  auth: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const response = await app.request(path, {
    method,
    headers: { "content-type": "application/json", authorization: auth },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : null };
}

const schedule = {
  kind: "schedule",
  cadence: { rule: { frequency: "daily" }, timeZone: "Europe/Oslo" },
};

/** The automation the client builds from the stored choice. */
const trigger = {
  name: "Daily triage",
  schedule: { type: "interval", everySeconds: 86_400 },
  agentConfig: {
    prompt: "Triage what came in today.",
    resources: [],
    tools: [],
    metadata: {},
    sandboxBackend: "none",
  },
};

async function setupChat(
  workspace: Workspace,
  auth: string,
  agentSetup: Record<string, unknown>,
): Promise<string> {
  const created = await call(auth, "POST", `/v1/workspaces/${workspace.workspaceId}/sessions`, {
    initialMessage: "Set up an agent",
    model: "scripted-model",
    metadata: { agentSetup, keep: "me" },
  });
  expect(created.status, JSON.stringify(created.json)).toBe(202);
  return created.json.id as string;
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-agent-setups");
  if (!shared) return;
  client = createDb(shared.appUrl);
  settings = testSettings({
    databaseUrl: shared.appUrl,
    productAccessMode: "managed",
    delegationSecret: DELEGATION_SECRET,
    sandboxBackend: "none",
  });
  const deps = {
    settings,
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: async ({
        onFailure,
      }: {
        onFailure?: (tx: unknown, error: unknown) => Promise<Error | null>;
      }) => {
        if (failingScheduleSyncs <= 0 || !onFailure) return;
        failingScheduleSyncs -= 1;
        const failure = await onFailure(client.db, new Error("schedule rejected"));
        if (failure) throw failure;
      },
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    },
    objectStorage: null,
    githubStateSecret: "agent-setups-test-state",
    documentIndexer: { indexDocument: async () => undefined },
    getDocumentServices: () => {
      throw new Error("document services are not used by agent setup tests");
    },
    resumeBoxById: async () => {
      throw new Error("sandbox resume is not used with backend=none");
    },
  } as unknown as ApiRouteDeps;
  app = createApp(deps);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 180_000);

describe("guided agent setup through the API (real PostgreSQL)", () => {
  test("kept on its chat, changed at the revision read, by the person who started it", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup state");
    for (const subject of ["user:alice", "user:bob"]) await member(workspace, subject);
    const alice = await bearer(workspace, "user:alice");
    const bob = await bearer(workspace, "user:bob");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"], updates: "#triage" },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;

    const read = await call(alice, "GET", path);
    expect(read.status, JSON.stringify(read.json)).toBe(200);
    expect(read.json.setup).toMatchObject({
      sessionId: chat,
      templateKey: "triage",
      describe: null,
      revision: 0,
      agentId: agentSetupAgentId(chat),
      agentAdded: false,
      triggerTaskId: null,
      choice: { tools: ["linear.app"], updates: { channel: "#triage" }, repositories: [] },
    });
    // Anyone who can open the chat sees it.
    expect((await call(bob, "GET", path)).status).toBe(200);

    const changed = {
      when: { kind: "event", key: "github:issues.opened" },
      tools: ["GitHub.com", "linear.app"],
      updates: null,
      scope: "the Payments project",
      approvals: [{ connector: "github.com", tool: "issue_update", permission: "ask" }],
    };
    const saved = await call(alice, "PUT", path, { expectedRevision: 0, choice: changed });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);
    expect(saved.json.setup).toMatchObject({
      revision: 1,
      choice: { tools: ["github.com", "linear.app"], scope: "the Payments project" },
    });
    // Every view reads the saved change.
    expect((await call(bob, "GET", path)).json.setup.revision).toBe(1);

    // A view that read revision 0 can't overwrite it.
    const stale = await call(alice, "PUT", path, { expectedRevision: 0, choice: changed });
    expect(stale.status).toBe(409);
    expect(stale.json.error.details.code).toBe("agent_setup_revision_conflict");
    // Sending it again fails the same way: read the setup again first.
    expect(stale.json.error.retryable).toBe(false);
    // A saved change tells every open view of the chat to read it again.
    const changes = await shared.admin<{ count: number }[]>`
      select count(*)::int as count from session_events
      where session_id = ${chat} and type = 'session.agent_setup.changed'`;
    expect(changes[0]!.count).toBe(1);
    // Concurrent saves at one revision: exactly one wins.
    const raced = await Promise.all(
      [1, 2, 3].map(() => call(alice, "PUT", path, { expectedRevision: 1, choice: changed })),
    );
    expect(raced.map((result) => result.status).sort()).toEqual([200, 409, 409]);

    // Only its creator changes it or turns it on.
    expect((await call(bob, "PUT", path, { expectedRevision: 2, choice: changed })).status).toBe(
      403,
    );
    expect((await call(bob, "POST", `${path}/activate`, { expectedRevision: 2 })).status).toBe(403);

    // Only the setup key changed; the chat's other metadata stays.
    const [row] = await shared.admin<{ metadata: Record<string, any> }[]>`
      select metadata from sessions where id = ${chat}`;
    expect(row!.metadata.keep).toBe("me");
    expect(row!.metadata.agentSetup).toMatchObject({ v: 1, templateKey: "triage", revision: 2 });

    // Any other chat isn't a setup.
    const plain = await call(alice, "POST", `/v1/workspaces/${workspace.workspaceId}/sessions`, {
      initialMessage: "Hello",
      model: "scripted-model",
    });
    const other = await call(
      alice,
      "GET",
      `/v1/workspaces/${workspace.workspaceId}/sessions/${plain.json.id}/agent-setup`,
    );
    expect(other.status).toBe(404);
    expect(other.json.error.details.code).toBe("agent_setup_not_found");

    // More Can use rules than an agent keeps is refused with a reason.
    const tooMany = await call(alice, "PUT", path, {
      expectedRevision: 2,
      choice: {
        when: { kind: "manual" },
        tools: Array.from({ length: 20 }, (_, index) => `tool${index}.com`),
        approvals: Array.from({ length: 50 }, (_, index) => ({
          connector: "*",
          tool: `tool_${index}`,
          permission: "ask",
        })),
      },
    });
    expect(tooMany.status).toBe(422);
    expect(tooMany.json.error.details.code).toBe("agent_setup_too_many_rules");
  });

  test("Turn on adds one agent and one trigger, however often and from however many views", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup activate");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"], updates: "#ops" },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    const saved = await call(alice, "PUT", path, {
      expectedRevision: 0,
      choice: {
        when: schedule,
        tools: ["linear.app", "github.com"],
        updates: "#ops",
        scope: "the Payments project",
        approvals: [{ connector: "github.com", tool: "pull_request_merge", permission: "ask" }],
      },
    });
    expect(saved.status, JSON.stringify(saved.json)).toBe(200);

    // Turning on what another view has since changed is refused.
    const stale = await call(alice, "POST", `${path}/activate`, { expectedRevision: 0, trigger });
    expect(stale.status).toBe(409);
    expect(stale.json.error.details.code).toBe("agent_setup_revision_conflict");

    const turnedOn = await Promise.all(
      [1, 2, 3].map(() =>
        call(alice, "POST", `${path}/activate`, { expectedRevision: 1, trigger }),
      ),
    );
    for (const result of turnedOn) {
      expect(result.status, JSON.stringify(result.json)).toBe(200);
      expect(result.json.triggerError).toBeNull();
    }
    expect(turnedOn.filter((result) => result.json.agentCreated)).toHaveLength(1);
    expect(turnedOn.filter((result) => result.json.triggerCreated)).toHaveLength(1);
    const agentId = agentSetupAgentId(chat);
    const triggerTaskId = agentSetupTriggerTaskId(chat);
    const again = await call(alice, "POST", `${path}/activate`, { expectedRevision: 1, trigger });
    expect(again.json).toMatchObject({
      agentCreated: false,
      triggerCreated: false,
      triggerError: null,
      setup: { agentId, active: true, agentAdded: true, triggerAdded: true, triggerTaskId },
    });
    // Turned on, its choice is fixed: the agent's page changes it now.
    const late = await call(alice, "PUT", path, {
      expectedRevision: 1,
      choice: { when: { kind: "manual" }, tools: [] },
    });
    expect(late.status).toBe(409);
    expect(late.json.error.details.code).toBe("agent_setup_already_on");

    const agents = await shared.admin<{ id: string }[]>`
      select id::text from agents where workspace_id = ${workspace.workspaceId}`;
    expect(agents).toEqual([{ id: agentId }]);
    const tasks = await shared.admin<{ id: string }[]>`
      select id::text from scheduled_tasks where workspace_id = ${workspace.workspaceId}`;
    expect(tasks).toEqual([{ id: triggerTaskId }]);

    // The agent has the chosen tools, approvals and scope.
    const agent = again.json.agent;
    expect(agent).toMatchObject({
      id: agentId,
      name: "Triage",
      visibility: "workspace",
      editAccess: "everyone",
      sourceSessionId: chat,
    });
    expect(agent.instructions).toEndWith("\n\nWhat to look at: the Payments project");
    expect(agent.toolPermissions).toEqual(
      expect.arrayContaining([
        { connector: "github.com", tool: "pull_request_merge", permission: "ask" },
        { connector: "github.com", tool: "create_pull_request", permission: "block" },
        { connector: "*", tool: "*", permission: "block" },
        { connector: "linear.app", tool: "*", permission: "allow" },
        { connector: "github.com", tool: "*", permission: "allow" },
        { connector: "slack.com", tool: "*", permission: "allow" },
      ]),
    );
    expect(agent.toolPermissions).not.toContainEqual({
      connector: "github.com",
      tool: "pull_request_merge",
      permission: "block",
    });

    // Its trigger starts the agent in a new chat each run and posts the update.
    const task = await call(
      alice,
      "GET",
      `/v1/workspaces/${workspace.workspaceId}/scheduled-tasks/${triggerTaskId}`,
    );
    expect(task.status).toBe(200);
    expect(task.json).toMatchObject({
      runMode: "new_session_per_run",
      metadata: { agentSetupSessionId: chat },
      agentConfig: { agentId },
    });
    expect(task.json.agentConfig.prompt).toBe(
      "Triage what came in today.\n\nWhen you're done, post a short update to #ops in Slack.",
    );

    // Removed on the agent's page, it isn't added back by another Turn on.
    const removed = await call(
      alice,
      "DELETE",
      `/v1/workspaces/${workspace.workspaceId}/scheduled-tasks/${triggerTaskId}`,
    );
    expect(removed.status).toBeLessThan(300);
    const afterRemoval = await call(alice, "POST", `${path}/activate`, {
      expectedRevision: 1,
      trigger,
    });
    expect(afterRemoval.json).toMatchObject({ triggerCreated: false, triggerError: null });
    expect(afterRemoval.json.setup).toMatchObject({ triggerAdded: true, triggerTaskId: null });

    // An agent removed since isn't added back under the setup's id.
    const deleted = await call(
      alice,
      "DELETE",
      `/v1/workspaces/${workspace.workspaceId}/agents/${agentId}`,
    );
    expect(deleted.status, JSON.stringify(deleted.json)).toBeLessThan(300);
    const readded = await call(alice, "POST", `${path}/activate`, { expectedRevision: 1 });
    expect(readded.status).toBe(409);
    expect(readded.json.error.details.code).toBe("agent_setup_agent_removed");
  });

  test("Turn on fixes the choice the agent and its later trigger are made from", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup fixed choice");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: { kind: "event", key: "github:issues.opened" }, tools: ["linear.app"] },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    // The agent first (an event's trigger is added from its own dialog).
    const agentOnly = await call(alice, "POST", `${path}/activate`, {
      expectedRevision: 0,
      trigger: null,
    });
    expect(agentOnly.status, JSON.stringify(agentOnly.json)).toBe(200);
    expect(agentOnly.json).toMatchObject({
      agentCreated: true,
      triggerCreated: false,
      setup: { active: true, triggerAdded: false, triggerTaskId: null },
    });
    // A change now would give the trigger a choice the agent doesn't have.
    const changed = await call(alice, "PUT", path, {
      expectedRevision: 0,
      choice: { when: schedule, tools: ["linear.app"], updates: "#ops" },
    });
    expect(changed.status).toBe(409);
    expect(changed.json.error.details.code).toBe("agent_setup_already_on");
    // Again without a trigger: nothing new.
    const repeat = await call(alice, "POST", `${path}/activate`, { expectedRevision: 0 });
    expect(repeat.json).toMatchObject({ agentCreated: false, triggerCreated: false });

    // Its trigger's schedule can't be saved: the agent stays on and says why.
    failingScheduleSyncs = 1;
    const failed = await call(alice, "POST", `${path}/activate`, { expectedRevision: 0, trigger });
    expect(failed.status, JSON.stringify(failed.json)).toBe(200);
    expect(failed.json.triggerCreated).toBe(false);
    expect(failed.json.triggerError).toMatchObject({ code: "schedule_sync_failed" });
    expect(failed.json.setup).toMatchObject({ triggerAdded: false, triggerTaskId: null });
    // Turn on again adds it, under a new id (the failed one's is spent).
    const retried = await call(alice, "POST", `${path}/activate`, {
      expectedRevision: 0,
      trigger,
    });
    expect(retried.json).toMatchObject({ triggerCreated: true, triggerError: null });
    const retriedId = agentSetupTriggerTaskId(chat, 1);
    expect(retried.json.setup).toMatchObject({ triggerAdded: true, triggerTaskId: retriedId });
    const live = await shared.admin<{ id: string }[]>`
      select id::text from scheduled_tasks
      where workspace_id = ${workspace.workspaceId} and deleted_at is null`;
    expect(live).toEqual([{ id: retriedId }]);
    // Built from the fixed choice: no Slack update was ever chosen.
    const task = await call(
      alice,
      "GET",
      `/v1/workspaces/${workspace.workspaceId}/scheduled-tasks/${retriedId}`,
    );
    expect(task.json.agentConfig.prompt).toBe("Triage what came in today.");
  });

  test("a Turn on whose agent can't be added leaves the choice open to change", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup failed turn on");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    // A repository she can't use (no github:use): the agent can't be added.
    const repositories = [{ githubRepositoryId: 101, githubInstallationId: 202 }];
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: { kind: "manual" }, tools: ["linear.app"], repositories },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    const refused = await call(alice, "POST", `${path}/activate`, { expectedRevision: 0 });
    expect(refused.status, JSON.stringify(refused.json)).toBeGreaterThanOrEqual(400);
    const after = await call(alice, "GET", path);
    expect(after.json.setup).toMatchObject({ active: false, agentAdded: false, revision: 0 });
    // She drops the repository and turns it on.
    const changed = await call(alice, "PUT", path, {
      expectedRevision: 0,
      choice: { when: { kind: "manual" }, tools: ["linear.app"], repositories: [] },
    });
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    // Under another name (as when a shared agent already has the ready-made one's).
    const on = await call(alice, "POST", `${path}/activate`, {
      expectedRevision: 1,
      name: "Payments triage",
    });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    expect(on.json).toMatchObject({ agentCreated: true, setup: { active: true, revision: 1 } });
    expect(on.json.agent.name).toBe("Payments triage");

    // Left fixed without its agent (a Turn on that stopped midway), and
    // `agentAdded: false` as a client might write it: a failed Turn on
    // still reopens it.
    const stopped = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: { kind: "manual" }, tools: ["linear.app"], repositories },
      activatedRevision: 0,
      agentAdded: false,
    });
    const stoppedPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${stopped}/agent-setup`;
    expect((await call(alice, "GET", stoppedPath)).json.setup.active).toBe(true);
    const again = await call(alice, "POST", `${stoppedPath}/activate`, { expectedRevision: 0 });
    expect(again.status).toBeGreaterThanOrEqual(400);
    expect((await call(alice, "GET", stoppedPath)).json.setup.active).toBe(false);
    const reopened = await call(alice, "PUT", stoppedPath, {
      expectedRevision: 0,
      choice: { when: { kind: "manual" }, tools: ["linear.app"], repositories: [] },
    });
    expect(reopened.status, JSON.stringify(reopened.json)).toBe(200);
  });

  test("a Turn on that fails after adding its agent keeps the choice fixed", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup failed after add");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const choice = { when: { kind: "manual" }, tools: ["linear.app"], repositories: [] };
    const chat = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    // Reading the agent's Slack availability, after it is saved, fails.
    await shared.admin`alter table agent_slack_installs rename to agent_slack_installs_hidden`;
    let failed: Awaited<ReturnType<typeof call>>;
    try {
      failed = await call(alice, "POST", `${path}/activate`, { expectedRevision: 0 });
    } finally {
      await shared.admin`alter table agent_slack_installs_hidden rename to agent_slack_installs`;
    }
    expect(failed.status).toBeGreaterThanOrEqual(500);
    const after = await call(alice, "GET", path);
    expect(after.json.setup).toMatchObject({ active: true, agentAdded: true, revision: 0 });
    const put = await call(alice, "PUT", path, {
      expectedRevision: 0,
      choice: { ...choice, tools: [] },
    });
    expect(put.status).toBe(409);
    expect(put.json.error.details.code).toBe("agent_setup_already_on");
    const on = await call(alice, "POST", `${path}/activate`, { expectedRevision: 0 });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    expect(on.json).toMatchObject({ agentCreated: false, setup: { active: true } });

    // An agent saved by a Turn on that hasn't noted it yet: the choice can't change.
    const pending = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    await createAgent(client.db, workspace, {
      id: agentSetupAgentId(pending),
      visibility: "workspace",
      ownerSubjectId: null,
      organizationAccess: "none",
      editAccess: "everyone",
      name: "Pending triage",
      description: "",
      avatar: null,
      instructions: "",
      memoryEnabled: false,
      templateKey: "triage",
      origin: "app",
      sourceSessionId: pending,
      createdBySubjectId: "user:alice",
      maxPerWorkspace: 100,
    });
    const pendingPut = await call(
      alice,
      "PUT",
      `/v1/workspaces/${workspace.workspaceId}/sessions/${pending}/agent-setup`,
      { expectedRevision: 0, choice: { ...choice, tools: [] } },
    );
    expect(pendingPut.status).toBe(409);
    expect(pendingPut.json.error.details.code).toBe("agent_setup_already_on");
  });

  test("what a reviewer posts is kept, changed and written into its Instructions at Turn on", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup posts");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const reviewer = agentTemplateByKey("pr-reviewer")!;
    const triage = agentTemplateByKey("triage")!;
    // The PR reviewer offers the choice with "bugs" by default. The template
    // JSON comes with the UX change; until then the test sets it.
    const offered = reviewer.setup!.posts;
    reviewer.setup!.posts = offered ?? "bugs";
    expect(reviewer.setup!.posts).toBe("bugs");
    try {
      // `change` is a PUT before Turn on; a change without `posts` leaves it out.
      const turnOn = async (
        templateKey: string,
        posts: string | null,
        change?: { posts?: string | null; scope?: string },
      ) => {
        const chat = await setupChat(workspace, alice, {
          v: 1,
          templateKey,
          choice: { when: { kind: "manual" }, tools: ["github.com"], posts },
        });
        const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
        expect((await call(alice, "GET", path)).json.setup.choice.posts).toBe(posts);
        const kept = change && "posts" in change ? change.posts : posts;
        let revision = 0;
        if (change) {
          const put = await call(alice, "PUT", path, {
            expectedRevision: 0,
            choice: { when: { kind: "manual" }, tools: ["github.com"], ...change },
          });
          expect(put.status, JSON.stringify(put.json)).toBe(200);
          expect(put.json.setup.choice.posts).toBe(kept);
          expect((await call(alice, "GET", path)).json.setup.choice.posts).toBe(kept);
          revision = 1;
        }
        const on = await call(alice, "POST", `${path}/activate`, {
          expectedRevision: revision,
          name: `${templateKey} ${posts ?? "default"} ${JSON.stringify(change ?? null)}`,
        });
        expect(on.status, JSON.stringify(on.json)).toBe(200);
        expect(on.json.setup.choice.posts).toBe(kept);
        return on.json.agent.instructions as string;
      };
      // The exact words are checked in core; here, which level reaches the agent.
      const posted = (posts: "critical" | "all", scope: string | null = null) =>
        agentSetupInstructions(reviewer.instructions, scope, posts);
      expect(await turnOn("pr-reviewer", "critical")).toBe(posted("critical"));
      expect(await turnOn("pr-reviewer", "critical", { posts: "all" })).toBe(posted("all"));
      expect(await turnOn("pr-reviewer", "all", { posts: "critical" })).toBe(posted("critical"));
      // A client that predates `posts` keeps it; null goes back to the default.
      expect(await turnOn("pr-reviewer", "all", { scope: "the API" })).toBe(
        posted("all", "the API"),
      );
      expect(await turnOn("pr-reviewer", "critical", { posts: null })).toBe(reviewer.instructions);
      // The template's default, chosen or not, is what its Instructions already
      // say, so the agent matches one added straight from the template.
      expect(await turnOn("pr-reviewer", "bugs")).toBe(reviewer.instructions);
      expect(await turnOn("pr-reviewer", null)).toBe(reviewer.instructions);
      // A template that offers no choice ignores one.
      expect(await turnOn("triage", "all")).toBe(triage.instructions);
    } finally {
      reviewer.setup!.posts = offered;
    }
  });

  test("a first record with odd server keys still changes and turns on", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup odd keys");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    // As a client might write them: read as 0 and not on.
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: { kind: "manual" }, tools: ["linear.app"] },
      revision: "2",
      activatedRevision: null,
      triggerAttempt: 1.5,
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    const read = await call(alice, "GET", path);
    expect(read.json.setup).toMatchObject({ revision: 0, active: false });
    const changed = await call(alice, "PUT", path, {
      expectedRevision: 0,
      choice: { when: { kind: "manual" }, tools: ["github.com"] },
    });
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    const on = await call(alice, "POST", `${path}/activate`, { expectedRevision: 1 });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    expect(on.json).toMatchObject({ agentCreated: true, setup: { active: true } });
  });

  test("When asked adds no trigger; a described agent doesn't turn on here", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup manual");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const manual = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: { kind: "manual" }, tools: [] },
    });
    const manualPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${manual}/agent-setup`;
    const on = await call(alice, "POST", `${manualPath}/activate`, {
      expectedRevision: 0,
      trigger,
    });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    expect(on.json).toMatchObject({
      agentCreated: true,
      triggerCreated: false,
      triggerError: null,
    });
    const tasks = await shared.admin`
      select 1 from scheduled_tasks where workspace_id = ${workspace.workspaceId}`;
    expect(tasks).toHaveLength(0);

    const described = await setupChat(workspace, alice, {
      v: 1,
      describe: "Watch the support queue",
      choice: { when: { kind: "manual" }, tools: [] },
    });
    const refused = await call(
      alice,
      "POST",
      `/v1/workspaces/${workspace.workspaceId}/sessions/${described}/agent-setup/activate`,
      { expectedRevision: 0 },
    );
    expect(refused.status).toBe(422);
    expect(refused.json.error.details.code).toBe("agent_setup_not_ready_made");
    // Its setup is kept the same way, with no agent of its own here.
    const describedSetup = await call(
      alice,
      "GET",
      `/v1/workspaces/${workspace.workspaceId}/sessions/${described}/agent-setup`,
    );
    expect(describedSetup.json.setup).toMatchObject({ agentId: null, agentAdded: false });
  });

  test("a setup chat and the chats it starts work under its floor", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup floor");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const choice = { when: { kind: "manual" }, tools: ["github.com"] };
    const chat = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    const child = await withSessionRlsActorContext({ subjectId: "user:alice" }, () =>
      createSession(client.db, {
        accountId: workspace.accountId,
        workspaceId: workspace.workspaceId,
        parentSessionId: chat,
        initialMessage: "Look closer",
        resources: [],
        metadata: {},
        createdBy: { kind: "subject", subjectId: "user:alice" },
        subjectId: "user:alice",
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      }),
    );
    for (const sessionId of [chat, child.id]) {
      const chain = await getSessionCanUseChain(client.db, {
        workspaceId: workspace.workspaceId,
        sessionId,
      });
      expect(chain.agents).toEqual([]);
      expect(agentSetupCanUseRuleSets(chain.setups)).toEqual([
        {
          agent: { id: agentSetupAgentId(chat), name: "Triage setup" },
          rules: agentSetupPreviewRules({ tools: ["github.com"] }),
          readsRun: true,
        },
      ]);
      // The push floor reads only the setups.
      const setupsOnly = await getSessionCanUseChain(client.db, {
        workspaceId: workspace.workspaceId,
        sessionId,
        setupsOnly: true,
      });
      expect(setupsOnly).toEqual(chain);
    }

    // It adds no automations itself: Turn on adds the agent's one trigger.
    // One described in words keeps them (its chat adds its own trigger), and
    // any other chat is unchanged.
    const described = await setupChat(workspace, alice, {
      v: 1,
      describe: "Watch the support queue",
      choice,
    });
    const plain = await call(alice, "POST", `/v1/workspaces/${workspace.workspaceId}/sessions`, {
      initialMessage: "Hello",
      model: "scripted-model",
    });
    const permissions = async (id: string) =>
      (
        await shared!.admin<{ permissions: string[] | null }[]>`
          select first_party_mcp_permissions as permissions from sessions where id = ${id}`
      )[0]!.permissions;
    const setupPermissions = await permissions(chat);
    // What the person holds of the usual set, but automations.
    expect(setupPermissions?.sort()).toEqual([
      "sessions:create",
      "sessions:read",
      "workspace:read",
    ]);
    expect(setupPermissions).not.toContain("scheduled_tasks:manage");
    expect(setupPermissions).not.toContain("scheduled_tasks:run");
    expect(await permissions(described)).toBeNull();
    expect(await permissions(plain.json.id)).toBeNull();
  });
});
