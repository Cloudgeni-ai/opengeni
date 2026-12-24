import { AsyncLocalStorage } from "node:async_hooks";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import type { Permission } from "@opengeni/contracts";
import { signDelegatedAccessToken } from "@opengeni/contracts";
import {
  agentSetupAgentId,
  agentSetupCanUseRuleSets,
  agentSetupInstructions,
  agentSetupPreviewRules,
  agentSetupTriggerTaskId,
  agentTemplateByKey,
  ScheduledTaskScheduleRejectedError,
  ScheduledTaskScheduleUnavailableError,
  type ApiRouteDeps,
} from "@opengeni/core";
import type { Settings } from "@opengeni/config";
import {
  claimSessionWorkForAttempt,
  createAgent,
  createDb,
  createSession,
  getSessionCanUseChain,
  sessionToolFacts,
  withSessionRlsActorContext,
  type DbClient,
} from "@opengeni/db";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { createApp } from "../src/app";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import { isAgentSetupChat } from "../src/mcp/agent-setup-tools";
import { callOrganizationAction } from "../src/organization-mcp/run";
import { reconcileExhaustedScheduledTasks } from "../src/scheduled-task-lifecycle";

// Guided agent setup through the API (real PostgreSQL): the setup kept on
// its chat with a revision, changed only by the person who started it, and
// Turn on adding one agent and one trigger however often, and from however
// many views, it is pressed. Its chat's Can use floor comes from the chain.

const DELEGATION_SECRET = "agent-setups-api-test-secret";

let shared: SharedTestDatabase | null = null;
let client: DbClient;
let app: ReturnType<typeof createApp>;
/** The same API with event triggers on, for setups whose trigger is an event. */
let eventApp: ReturnType<typeof createApp>;
let settings: Settings;
let deps: ApiRouteDeps;

type Workspace = { accountId: string; workspaceId: string };

const noop = async () => undefined;
/** Schedule syncs to fail (as Temporal rejecting a schedule) before the next one succeeds. */
let failingScheduleSyncs = 0;
/**
 * `rejected`: the scheduler answers with an error that may pass (retried).
 * `invalid`: it can never accept the schedule as written (Temporal's
 * INVALID_ARGUMENT). `uncommitted`: the sync's own transaction fails (no
 * undo; the saved task and its entry stay).
 */
/** `invalid`: the schedule can't be built; `invalid_argument`: Temporal refuses the write as invalid. */
type ScheduleSyncOutcome =
  | "registered"
  | "rejected"
  | "invalid"
  | "invalid_argument"
  | "unreachable"
  | "uncommitted";
/** What the next schedule syncs do, in order, once each (then `failingScheduleSyncs`). */
const scheduleSyncPlan: (() => ScheduleSyncOutcome | Promise<ScheduleSyncOutcome>)[] = [];
/** The task id of every schedule sync. */
const scheduleSyncs: string[] = [];
/** Runs started by hand; Temporal starts each workflow id once. */
const runStarts: { taskId: string; workflowId: string }[] = [];

/** Holds the next schedule sync until it is settled, and says when it has started. */
function holdNextScheduleSync(): {
  started: Promise<void>;
  settle: (outcome: ScheduleSyncOutcome) => void;
} {
  let start!: () => void;
  let settle!: (outcome: ScheduleSyncOutcome) => void;
  const started = new Promise<void>((resolve) => (start = resolve));
  const outcome = new Promise<ScheduleSyncOutcome>((resolve) => (settle = resolve));
  scheduleSyncPlan.push(() => {
    start();
    return outcome;
  });
  return { started, settle };
}

/**
 * Holds every agent insert of a workspace (createAgent's workspace lock)
 * until released, so a Turn on can be stopped where it adds its agent.
 */
async function holdAgentInserts(workspaceId: string): Promise<() => Promise<void>> {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let locked!: () => void;
  const held = new Promise<void>((resolve) => (locked = resolve));
  const done = shared!.admin.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtextextended(${`agents:${workspaceId}`}, 0))`;
    locked();
    await released;
  });
  await held;
  return async () => {
    release();
    await done;
  };
}

/** Waits until `count` agent inserts are waiting on a held workspace. */
async function agentInsertsWaiting(count: number): Promise<void> {
  for (let attempt = 0; attempt < 800; attempt += 1) {
    const [waiting] = await shared!.admin<{ n: number }[]>`
      select count(*)::int as n from pg_stat_activity
      where wait_event_type = 'Lock' and wait_event = 'advisory'
        and query like '%pg_advisory_xact_lock%'`;
    if (waiting!.n >= count) return;
    await Bun.sleep(25);
  }
  throw new Error(`fewer than ${count} Turn ons reached their agent insert`);
}

/** What a Turn on whose agent couldn't be added writes: the choice open again. */
async function reopenAsFailedTurnOn(sessionId: string): Promise<void> {
  await shared!.admin`
    update sessions
    set metadata = jsonb_set(metadata, '{agentSetup,activatedRevision}', 'null'::jsonb)
    where id = ${sessionId}`;
}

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
  via: ReturnType<typeof createApp> = app,
): Promise<{ status: number; json: any }> {
  const response = await via.request(path, {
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
  deps = {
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
        task,
        onFailure,
      }: {
        task: { id: string };
        onFailure?: (tx: unknown, error: unknown) => Promise<Error | null>;
      }) => {
        scheduleSyncs.push(task.id);
        const planned = scheduleSyncPlan.shift();
        let outcome: ScheduleSyncOutcome = "registered";
        if (planned) outcome = await planned();
        else if (failingScheduleSyncs > 0 && onFailure) {
          failingScheduleSyncs -= 1;
          outcome = "rejected";
        }
        if (outcome === "registered" || !onFailure) return;
        if (outcome === "uncommitted") throw new Error("could not commit");
        const failure = await onFailure(
          client.db,
          outcome === "unreachable"
            ? new ScheduledTaskScheduleUnavailableError(new Error("scheduler unreachable"))
            : outcome === "invalid"
              ? new ScheduledTaskScheduleRejectedError(new RangeError("invalid schedule"), {
                  scheduleUnbuildable: true,
                })
              : outcome === "invalid_argument"
                ? new ScheduledTaskScheduleRejectedError(new Error("INVALID_ARGUMENT"))
                : new Error("schedule rejected"),
        );
        if (failure) throw failure;
      },
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: async ({
        task,
        triggerWorkflowId,
      }: {
        task: { id: string };
        triggerWorkflowId: string;
      }) => {
        runStarts.push({ taskId: task.id, workflowId: triggerWorkflowId });
      },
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
  eventApp = createApp({
    ...deps,
    settings: testSettings({
      databaseUrl: shared.appUrl,
      productAccessMode: "managed",
      delegationSecret: DELEGATION_SECRET,
      sandboxBackend: "none",
      eventTriggersEnabled: true,
      publicBaseUrl: "https://opengeni.example",
      environmentsEncryptionKey: randomBytes(32).toString("base64"),
    }),
  });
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
      // Every view has the trigger. One that reads it while its registration
      // is still in flight sees it as saved and pending, not as failed.
      expect(result.json.triggerError).toBeNull();
      expect(result.json.setup.triggerAdded).toBe(true);
      if (result.json.triggerCreated) expect(result.json.setup.triggerPending).toBe(false);
    }
    expect(turnedOn.filter((result) => result.json.agentCreated)).toHaveLength(1);
    expect(turnedOn.filter((result) => result.json.triggerCreated)).toHaveLength(1);
    const agentId = agentSetupAgentId(chat);
    const triggerTaskId = agentSetupTriggerTaskId(chat);
    const settled = await call(alice, "GET", path);
    expect(settled.json.setup).toMatchObject({ triggerAdded: true, triggerPending: false });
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

    // Its trigger's schedule is refused for now: the trigger is kept for the
    // scheduler to register, and Turn on again changes nothing.
    failingScheduleSyncs = 1;
    const kept = await call(alice, "POST", `${path}/activate`, { expectedRevision: 0, trigger });
    expect(kept.status, JSON.stringify(kept.json)).toBe(200);
    const keptId = agentSetupTriggerTaskId(chat);
    expect(kept.json).toMatchObject({
      triggerCreated: true,
      triggerError: null,
    });
    expect(kept.json.setup).toMatchObject({
      triggerAdded: true,
      triggerTaskId: keptId,
      triggerPending: true,
    });
    const retried = await call(alice, "POST", `${path}/activate`, {
      expectedRevision: 0,
      trigger,
    });
    expect(retried.json).toMatchObject({
      triggerCreated: false,
      triggerError: null,
    });
    expect(retried.json.setup).toMatchObject({ triggerAdded: true, triggerTaskId: keptId });
    const live = await shared.admin<{ id: string }[]>`
      select id::text from scheduled_tasks
      where workspace_id = ${workspace.workspaceId} and deleted_at is null`;
    expect(live).toEqual([{ id: keptId }]);
    // Built from the fixed choice: no Slack update was ever chosen.
    const task = await call(
      alice,
      "GET",
      `/v1/workspaces/${workspace.workspaceId}/scheduled-tasks/${keptId}`,
    );
    expect(task.json.agentConfig.prompt).toBe("Triage what came in today.");
  });

  /** Turn on as the review does, then (when asked, and its trigger is on) start its first run. */
  async function turnOnAndRun(
    workspace: Workspace,
    auth: string,
    chat: string,
    body: Record<string, unknown>,
    options: { runNow?: boolean; via?: ReturnType<typeof createApp> } = {},
  ): Promise<{ status: number; json: any }> {
    const via = options.via ?? app;
    const base = `/v1/workspaces/${workspace.workspaceId}`;
    const turnedOn = await call(
      auth,
      "POST",
      `${base}/sessions/${chat}/agent-setup/activate`,
      body,
      via,
    );
    const taskId = turnedOn.json?.setup?.triggerTaskId;
    // As the review does: the first run waits while the schedule is pending,
    // and doesn't start while it failed.
    const ready =
      !turnedOn.json?.triggerError &&
      !turnedOn.json?.setup?.triggerPending &&
      !turnedOn.json?.setup?.triggerFailed;
    if (options.runNow && turnedOn.status === 200 && ready && taskId) {
      const run = await call(
        auth,
        "POST",
        `${base}/scheduled-tasks/${taskId}/trigger`,
        { triggerId: `agent-setup-first-run:${chat}` },
        via,
      );
      expect(run.status, JSON.stringify(run.json)).toBe(202);
    }
    return turnedOn;
  }

  /**
   * Turn on in two views while the first one's trigger schedule is still
   * registering: the second starts once the first's task is saved, then the
   * first's registration ends with `outcome`. `next` is what later syncs do.
   */
  async function raceTurnOn<T>(
    turnOn: () => Promise<T>,
    outcome: ScheduleSyncOutcome,
    next: ScheduleSyncOutcome[] = [],
  ): Promise<[T, T]> {
    scheduleSyncPlan.length = 0;
    const held = holdNextScheduleSync();
    for (const later of next) scheduleSyncPlan.push(() => later);
    const first = turnOn();
    await held.started;
    const second = turnOn();
    // Long enough for the second view to read the task the first has saved.
    await Bun.sleep(500);
    held.settle(outcome);
    return await Promise.all([first, second]);
  }

  async function liveTasks(workspace: Workspace): Promise<string[]> {
    const rows = await shared!.admin<{ id: string }[]>`
      select id::text from scheduled_tasks
      where workspace_id = ${workspace.workspaceId} and deleted_at is null order by id`;
    return rows.map((row) => row.id);
  }

  /** The task as saved, with what its next run is computed from. */
  async function savedTask(taskId: string): Promise<unknown> {
    const [row] = await shared!.admin<{ task: unknown }[]>`
      select to_jsonb(t) as task from scheduled_tasks t where id = ${taskId}`;
    return row?.task;
  }

  /** Registration entries the scheduler still has to complete for a task. */
  async function pendingRegistrations(taskId: string): Promise<number> {
    const [row] = await shared!.admin<{ count: number }[]>`
      select count(*)::int as count from scheduled_task_schedule_outbox where task_id = ${taskId}`;
    return row!.count;
  }

  /** Its registration entry is parked: retried only rarely (after a day at first). */
  async function parkedRegistration(taskId: string): Promise<boolean> {
    const [row] = await shared!.admin<{ parked: boolean }[]>`
      select next_attempt_at > now() + interval '23 hours' as parked
      from scheduled_task_schedule_outbox where task_id = ${taskId}`;
    return row?.parked ?? false;
  }

  /**
   * Lifecycle pump passes, as the API runs them, with the scheduler answering
   * `outcome` for this task (other tests' entries are only put off). Returns
   * whether this task was synced and what the pump said about it.
   */
  async function pumpScheduler(
    taskId: string,
    outcome: "registered" | "rejected" | "invalid",
  ): Promise<{ synced: number; warnings: string[]; errors: string[] }> {
    const said = { synced: 0, warnings: [] as string[], errors: [] as string[] };
    for (let pass = 0; pass < 20; pass += 1) {
      let due = 0;
      await reconcileExhaustedScheduledTasks({
        db: client.db,
        sync: async (task) => {
          due += 1;
          if (task.id !== taskId) throw new Error("another test's task");
          said.synced += 1;
          if (outcome === "invalid")
            throw new ScheduledTaskScheduleRejectedError(new Error("invalid schedule"));
          if (outcome === "rejected") throw new Error("schedule rejected");
        },
        observability: {
          error: (message: string, fields?: { taskId?: string }) => {
            if (fields?.taskId === taskId) said.errors.push(message);
          },
          warn: (message: string, fields?: { taskId?: string }) => {
            if (fields?.taskId === taskId) said.warnings.push(message);
          },
        } as never,
      });
      if (due === 0 || said.synced > 0) break;
    }
    return said;
  }

  test("racing Turn ons whose registration fails late both have the one trigger, kept for the scheduler, run once", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup trigger race");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"] },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    runStarts.length = 0;
    const turnOn = () =>
      turnOnAndRun(workspace, alice, chat, { expectedRevision: 0, trigger }, { runNow: true });
    const id = agentSetupTriggerTaskId(chat);

    // The second view reads the task the first has saved while its schedule
    // is still registering; the registration then fails. Nothing undoes the
    // saved task: both views have it, saying its schedule is still pending
    // (the scheduler retries it), and neither starts its first run yet.
    const [first, second] = await raceTurnOn(turnOn, "rejected");
    expect(first.status, JSON.stringify(first.json)).toBe(200);
    expect(first.json).toMatchObject({
      agentCreated: true,
      triggerCreated: true,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: id, triggerPending: true },
    });
    expect(second.status, JSON.stringify(second.json)).toBe(200);
    expect(second.json).toMatchObject({
      triggerCreated: false,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: id, triggerPending: true },
    });
    expect(await liveTasks(workspace)).toEqual([id]);
    expect(await pendingRegistrations(id)).toBeGreaterThan(0);
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      triggerAdded: true,
      triggerTaskId: id,
      triggerPending: true,
    });
    expect(runStarts).toEqual([]);

    // The scheduler registers it: from two views now, it is on and its
    // first run starts once, on the one trigger.
    await shared.admin`delete from scheduled_task_schedule_outbox where task_id = ${id}`;
    const on = await Promise.all([turnOn(), turnOn()]);
    for (const result of on) {
      expect(result.json).toMatchObject({
        triggerCreated: false,
        triggerError: null,
        setup: { triggerAdded: true, triggerTaskId: id, triggerPending: false },
      });
    }
    expect(new Set(runStarts.map((run) => run.taskId))).toEqual(new Set([id]));
    expect(new Set(runStarts.map((run) => run.workflowId)).size).toBe(1);

    // Again, from two views: no second task, no schedule written again (its
    // next run stays where it was) and no second first run.
    const saved = await savedTask(id);
    const syncs = scheduleSyncs.length;
    const again = await Promise.all([turnOn(), turnOn()]);
    for (const result of again) {
      expect(result.json).toMatchObject({
        triggerCreated: false,
        triggerError: null,
        setup: { triggerAdded: true, triggerTaskId: id },
      });
    }
    expect(scheduleSyncs).toHaveLength(syncs);
    expect(await savedTask(id)).toEqual(saved);
    expect(await liveTasks(workspace)).toEqual([id]);
    expect(new Set(runStarts.map((run) => run.workflowId)).size).toBe(1);

    // A late success: the same one trigger, registered.
    const okChat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"] },
    });
    const okId = agentSetupTriggerTaskId(okChat);
    const [okFirst, okSecond] = await raceTurnOn(
      () => turnOnAndRun(workspace, alice, okChat, { expectedRevision: 0, trigger }),
      "registered",
    );
    expect(okFirst.json).toMatchObject({
      triggerCreated: true,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: okId, triggerPending: false },
    });
    // The second read it while it was still registering: saved, not failed.
    expect(okSecond.json).toMatchObject({
      triggerCreated: false,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: okId },
    });
    expect(await pendingRegistrations(okId)).toBe(0);
    const okPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${okChat}/agent-setup`;
    expect((await call(alice, "GET", okPath)).json.setup).toMatchObject({
      triggerAdded: true,
      triggerTaskId: okId,
      triggerPending: false,
    });
  });

  test("a Turn on still registering when another takes over keeps the trigger that view reported", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup trigger takeover");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"] },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    const id = agentSetupTriggerTaskId(chat);
    scheduleSyncPlan.length = 0;
    const held = holdNextScheduleSync();
    const first = turnOnAndRun(workspace, alice, chat, { expectedRevision: 0, trigger });
    await held.started;
    // However long the first takes (here, whatever held it ran out), another
    // Turn on goes ahead and reports the saved trigger.
    await shared.admin`
      update sessions set metadata = metadata #- '{agentSetup,triggerClaim}' where id = ${chat}`;
    const second = await turnOnAndRun(workspace, alice, chat, { expectedRevision: 0, trigger });
    expect(second.json).toMatchObject({
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: id, triggerPending: true },
    });
    // The first's registration then fails: the trigger the second reported stands.
    held.settle("rejected");
    const failedLate = await first;
    expect(failedLate.json).toMatchObject({
      triggerCreated: true,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: id, triggerPending: true },
    });
    expect(await liveTasks(workspace)).toEqual([id]);
    expect(await pendingRegistrations(id)).toBeGreaterThan(0);
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      triggerAdded: true,
      triggerTaskId: id,
      triggerPending: true,
    });
  });

  test("a saved trigger whose registration is pending is noted, not saved or registered again", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup trigger pending");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const turnOn = (chat: string) =>
      turnOnAndRun(workspace, alice, chat, { expectedRevision: 0, trigger });

    // With the scheduler unreachable, or the sync's own commit failing, the
    // saved task is kept for the scheduler, which registers it later.
    for (const outcome of ["unreachable", "uncommitted"] as const) {
      const chat = await setupChat(workspace, alice, {
        v: 1,
        templateKey: "triage",
        choice: { when: schedule, tools: ["linear.app"] },
      });
      const id = agentSetupTriggerTaskId(chat);
      scheduleSyncPlan.length = 0;
      scheduleSyncPlan.push(() => outcome);
      const kept = await turnOn(chat);
      expect(kept.json, outcome).toMatchObject({
        triggerCreated: true,
        triggerError: null,
        setup: { triggerAdded: true, triggerTaskId: id, triggerPending: true },
      });
      expect(await pendingRegistrations(id)).toBeGreaterThan(0);

      // A Turn on that stopped before saying so (its note gone): the next
      // one has the pending trigger, without saving or registering it again.
      await shared.admin`
        update sessions set metadata = jsonb_set(metadata, '{agentSetup,triggerAdded}', 'false')
        where id = ${chat}`;
      const saved = await savedTask(id);
      const syncs = scheduleSyncs.length;
      const noted = await turnOn(chat);
      expect(noted.json, outcome).toMatchObject({
        triggerCreated: false,
        triggerError: null,
        setup: { triggerAdded: true, triggerTaskId: id, triggerPending: true },
      });
      expect(scheduleSyncs).toHaveLength(syncs);
      expect(await savedTask(id)).toEqual(saved);
      expect(await liveTasks(workspace)).toContain(id);
    }
  });

  test("a trigger that couldn't be saved is added by the next Turn on; a setup noted without one recovers", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup trigger retry");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"] },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    const id = agentSetupTriggerTaskId(chat);

    // Refused before anything was saved: it says why, and nothing stands.
    const refused = await turnOnAndRun(workspace, alice, chat, {
      expectedRevision: 0,
      trigger: { ...trigger, schedule: { type: "interval", everySeconds: -1 } },
    });
    expect(refused.status, JSON.stringify(refused.json)).toBe(200);
    expect(refused.json).toMatchObject({
      agentCreated: true,
      triggerCreated: false,
      triggerError: { message: expect.any(String) },
      setup: { triggerAdded: false, triggerTaskId: null },
    });
    expect(await liveTasks(workspace)).toEqual([]);
    const retried = await turnOnAndRun(workspace, alice, chat, { expectedRevision: 0, trigger });
    expect(retried.json).toMatchObject({
      triggerCreated: true,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: id },
    });
    expect(await liveTasks(workspace)).toEqual([id]);

    // A setup noted as having a trigger that doesn't exist (an earlier
    // build's lost race) says so, and Turn on adds it.
    const stuck = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"] },
    });
    await shared.admin`
      update sessions set metadata = jsonb_set(metadata, '{agentSetup,triggerAdded}', 'true')
      where id = ${stuck}`;
    const stuckPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${stuck}/agent-setup`;
    expect((await call(alice, "GET", stuckPath)).json.setup).toMatchObject({
      triggerAdded: false,
      triggerTaskId: null,
    });
    const recovered = await turnOnAndRun(workspace, alice, stuck, {
      expectedRevision: 0,
      trigger,
    });
    const stuckId = agentSetupTriggerTaskId(stuck);
    expect(recovered.json).toMatchObject({
      triggerCreated: true,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: stuckId },
    });
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      triggerAdded: true,
      triggerTaskId: id,
    });
  });

  test("a time zone the scheduler doesn't know is refused where it's chosen; the fixed choice turns on", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup trigger time zone");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"] },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    const id = agentSetupTriggerTaskId(chat);
    const misspelt = (timeZone: string) => ({
      when: { kind: "schedule", cadence: { rule: { frequency: "daily" }, timeZone } },
      tools: ["linear.app"],
    });

    // Chosen in the setup: refused with the reason, and nothing changes.
    const refusedChoice = await call(alice, "PUT", path, {
      expectedRevision: 0,
      choice: misspelt("Europe/Osol"),
    });
    expect(refusedChoice.status, JSON.stringify(refusedChoice.json)).toBe(422);
    expect(refusedChoice.json.error).toMatchObject({
      code: "validation_failed",
      retryable: false,
    });
    expect(JSON.stringify(refusedChoice.json)).toContain("Europe/Osol");
    expect(JSON.stringify(refusedChoice.json)).toContain("Europe/Oslo");
    // A fixed offset: this runtime reads it, the scheduler loads zones by name.
    const offset = await call(alice, "PUT", path, {
      expectedRevision: 0,
      choice: misspelt("+01:00"),
    });
    expect(offset.status, JSON.stringify(offset.json)).toBe(422);
    expect(offset.json.error).toMatchObject({ code: "validation_failed", retryable: false });
    expect((await call(alice, "GET", path)).json.setup.revision).toBe(0);
    // Only where the scheduler reads the zone: an hourly rule runs on an
    // interval, so its zone isn't checked.
    const hourly = await call(alice, "PUT", path, {
      expectedRevision: 0,
      choice: {
        when: {
          kind: "schedule",
          cadence: { rule: { frequency: "hourly" }, timeZone: "Europe/Osol" },
        },
        tools: ["linear.app"],
      },
    });
    expect(hourly.status, JSON.stringify(hourly.json)).toBe(200);
    // A known name in other letter case is accepted.
    const lowerCase = await call(alice, "PUT", path, {
      expectedRevision: hourly.json.setup.revision,
      choice: misspelt("europe/oslo"),
    });
    expect(lowerCase.status, JSON.stringify(lowerCase.json)).toBe(200);
    const revision = lowerCase.json.setup.revision as number;
    // Monthly: the calendar schedule has no day of month yet, so it would run
    // every day. Refused where it's chosen, and at Turn on nothing is saved.
    const monthly = await call(alice, "PUT", path, {
      expectedRevision: revision,
      choice: {
        when: {
          kind: "schedule",
          cadence: {
            rule: { frequency: "monthly", dayOfMonth: 1, time: "09:00" },
            timeZone: "Europe/Oslo",
          },
        },
        tools: ["linear.app"],
      },
    });
    expect(monthly.status, JSON.stringify(monthly.json)).toBe(422);
    expect(monthly.json.error).toMatchObject({ code: "validation_failed", retryable: false });
    const monthlySyncs = scheduleSyncs.length;
    const monthlyTurnOn = await turnOnAndRun(workspace, alice, chat, {
      expectedRevision: revision,
      trigger: {
        ...trigger,
        schedule: {
          type: "calendar",
          timeZone: "Europe/Oslo",
          hour: 9,
          minute: 0,
          daysOfMonth: [1],
        },
      },
    });
    expect(monthlyTurnOn.status, JSON.stringify(monthlyTurnOn.json)).toBe(200);
    expect(monthlyTurnOn.json).toMatchObject({
      triggerCreated: false,
      triggerError: { code: "validation_failed", message: expect.stringContaining("monthly") },
      setup: { triggerAdded: false, triggerTaskId: null },
    });
    expect(scheduleSyncs).toHaveLength(monthlySyncs);
    expect(await liveTasks(workspace)).toEqual([]);
    // A trigger built with it: not saved (nothing to register forever), and
    // the Turn on says why.
    const calendar = { type: "calendar", timeZone: "Europe/Osol", hour: 9, minute: 0 };
    const syncs = scheduleSyncs.length;
    const refused = await turnOnAndRun(
      workspace,
      alice,
      chat,
      { expectedRevision: revision, trigger: { ...trigger, schedule: calendar } },
      { runNow: true },
    );
    expect(refused.status, JSON.stringify(refused.json)).toBe(200);
    expect(refused.json).toMatchObject({
      triggerCreated: false,
      triggerError: { message: expect.stringContaining("Europe/Osol") },
      setup: { triggerAdded: false, triggerTaskId: null, triggerFailed: false },
    });
    expect(scheduleSyncs).toHaveLength(syncs);
    expect(await liveTasks(workspace)).toEqual([]);
    expect(await pendingRegistrations(id)).toBe(0);

    // Fixed: it turns on.
    runStarts.length = 0;
    const fixed = await turnOnAndRun(
      workspace,
      alice,
      chat,
      {
        expectedRevision: revision,
        trigger: { ...trigger, schedule: { ...calendar, timeZone: "europe/oslo" } },
      },
      { runNow: true },
    );
    expect(fixed.json).toMatchObject({
      triggerCreated: true,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: id, triggerPending: false, triggerFailed: false },
    });
    expect(runStarts.map((run) => run.taskId)).toEqual([id]);
    // Saved as the scheduler reads it.
    expect(await savedTask(id)).toMatchObject({ schedule: { timeZone: "Europe/Oslo" } });
  });

  test("a setup saved with a schedule the scheduler can't run is refused at Turn on before anything is added", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup saved schedule refused");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const daily = (timeZone: string) => ({
      when: { kind: "schedule", cadence: { rule: { frequency: "daily" }, timeZone } },
      tools: ["linear.app"],
    });
    // Saved with the chat (not through the PUT) as a schedule the scheduler
    // can't run: Turn on refuses it before adding anything, so the choice
    // can still be changed, and then it turns on.
    for (const [cadence, named] of [
      [
        { rule: { frequency: "monthly", dayOfMonth: 1, time: "09:00" }, timeZone: "Europe/Oslo" },
        "monthly",
      ],
      [{ rule: { frequency: "daily" }, timeZone: "Europe/Osol" }, "Europe/Osol"],
      [{ rule: { frequency: "daily" }, timeZone: "+01:00" }, "+01:00"],
    ] as const) {
      const seeded = await setupChat(workspace, alice, {
        v: 1,
        templateKey: "triage",
        choice: { when: { kind: "schedule", cadence }, tools: ["linear.app"] },
      });
      const seededPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${seeded}/agent-setup`;
      const syncsBefore = scheduleSyncs.length;
      const seededTurnOn = await turnOnAndRun(workspace, alice, seeded, {
        expectedRevision: 0,
        trigger: {
          ...trigger,
          schedule: { type: "calendar", timeZone: "Europe/Oslo", hour: 9, minute: 0 },
        },
      });
      expect(seededTurnOn.status, JSON.stringify(seededTurnOn.json)).toBe(422);
      expect(seededTurnOn.json.error).toMatchObject({
        code: "validation_failed",
        retryable: false,
      });
      expect(JSON.stringify(seededTurnOn.json)).toContain(named);
      expect(scheduleSyncs).toHaveLength(syncsBefore);
      const agents = await shared.admin<{ id: string }[]>`
        select id::text from agents where id = ${agentSetupAgentId(seeded)}`;
      expect(agents).toEqual([]);
      expect((await call(alice, "GET", seededPath)).json.setup).toMatchObject({
        revision: 0,
        agentAdded: false,
        triggerAdded: false,
      });
      // Changed: it turns on.
      const changedChoice = await call(alice, "PUT", seededPath, {
        expectedRevision: 0,
        choice: daily("Europe/Oslo"),
      });
      expect(changedChoice.status, JSON.stringify(changedChoice.json)).toBe(200);
      const on = await turnOnAndRun(workspace, alice, seeded, {
        expectedRevision: changedChoice.json.setup.revision,
        trigger,
      });
      expect(on.status, JSON.stringify(on.json)).toBe(200);
      expect(on.json).toMatchObject({
        agentCreated: true,
        triggerCreated: true,
        triggerError: null,
        setup: { agentAdded: true, triggerTaskId: agentSetupTriggerTaskId(seeded) },
      });
    }
  });

  test("a schedule the scheduler can never accept reads as failed, isn't retried, and recovers once changed", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup trigger failed");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"] },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    const id = agentSetupTriggerTaskId(chat);
    const turnOn = () =>
      turnOnAndRun(workspace, alice, chat, { expectedRevision: 0, trigger }, { runNow: true });
    runStarts.length = 0;

    // Saved, never undone, and said to have failed: not pending, and no
    // first run on a trigger that won't fire.
    scheduleSyncPlan.length = 0;
    scheduleSyncPlan.push(() => "invalid");
    const failed = await turnOn();
    expect(failed.status, JSON.stringify(failed.json)).toBe(200);
    expect(failed.json).toMatchObject({
      triggerCreated: true,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: id, triggerPending: false, triggerFailed: true },
    });
    expect(runStarts).toEqual([]);
    expect(await liveTasks(workspace)).toEqual([id]);
    expect(await parkedRegistration(id)).toBe(true);
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      triggerTaskId: id,
      triggerPending: false,
      triggerFailed: true,
    });

    // Not retried every minute: the pump leaves it, and Turn on again
    // neither saves nor registers it again.
    expect((await pumpScheduler(id, "invalid")).synced).toBe(0);
    // Still failed right up to its rare retry, not pending in the hour before.
    await shared.admin`
      update scheduled_task_schedule_outbox
      set created_at = now() - interval '23 hours 50 minutes', next_attempt_at = now() + interval '10 minutes'
      where task_id = ${id}`;
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      triggerPending: false,
      triggerFailed: true,
    });
    const syncs = scheduleSyncs.length;
    expect((await turnOn()).json).toMatchObject({
      triggerCreated: false,
      setup: { triggerFailed: true },
    });
    expect(scheduleSyncs).toHaveLength(syncs);
    expect(runStarts).toEqual([]);

    // Found by the pump instead (its entry due): parked, said once.
    await shared.admin`
      update scheduled_task_schedule_outbox set next_attempt_at = now() where task_id = ${id}`;
    const parked = await pumpScheduler(id, "invalid");
    expect(parked).toMatchObject({ synced: 1, errors: [] });
    expect(parked.warnings).toHaveLength(1);
    expect(await parkedRegistration(id)).toBe(true);
    expect((await pumpScheduler(id, "invalid")).synced).toBe(0);

    // Renamed and paused on its page while failed: neither caused the
    // rejection, so both stand, and it stays failed (not retried).
    const taskPath = `/v1/workspaces/${workspace.workspaceId}/scheduled-tasks/${id}`;
    scheduleSyncPlan.push(() => "invalid");
    const renamed = await call(alice, "PATCH", taskPath, { name: "Renamed while failed" });
    expect(renamed.status, JSON.stringify(renamed.json)).toBe(200);
    expect(await savedTask(id)).toMatchObject({ name: "Renamed while failed" });
    expect(await parkedRegistration(id)).toBe(true);
    scheduleSyncPlan.push(() => "invalid");
    const paused = await call(alice, "PATCH", taskPath, { status: "paused" });
    expect(paused.status, JSON.stringify(paused.json)).toBe(200);
    expect(await savedTask(id)).toMatchObject({ status: "paused" });
    expect(await parkedRegistration(id)).toBe(true);
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({ triggerFailed: true });
    expect((await pumpScheduler(id, "invalid")).synced).toBe(0);
    // Temporal itself refusing a rename (not the saved schedule) undoes it.
    scheduleSyncPlan.push(() => "invalid_argument");
    const refusedRename = await call(alice, "PATCH", taskPath, { name: "Refused rename" });
    expect(refusedRename.status, JSON.stringify(refusedRename.json)).toBeGreaterThanOrEqual(400);
    expect(await savedTask(id)).toMatchObject({ name: "Renamed while failed" });

    // Fixed on its page: its schedule changes, so it's tried again at once.
    const changed = await call(
      alice,
      "PATCH",
      `/v1/workspaces/${workspace.workspaceId}/scheduled-tasks/${id}`,
      { schedule: { type: "interval", everySeconds: 43_200 }, status: "active" },
    );
    expect(changed.status, JSON.stringify(changed.json)).toBe(200);
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      triggerFailed: false,
    });
    expect(await parkedRegistration(id)).toBe(false);
    expect((await pumpScheduler(id, "registered")).synced).toBe(1);
    expect(await pendingRegistrations(id)).toBe(0);
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      triggerTaskId: id,
      triggerPending: false,
      triggerFailed: false,
    });
    const on = await turnOn();
    expect(on.json).toMatchObject({ triggerCreated: false, triggerError: null });
    expect(runStarts.map((run) => run.taskId)).toEqual([id]);

    // Removed while failed: its parked entry is settled, not left behind.
    const other = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"] },
    });
    const otherId = agentSetupTriggerTaskId(other);
    scheduleSyncPlan.push(() => "invalid");
    expect(
      (await turnOnAndRun(workspace, alice, other, { expectedRevision: 0, trigger })).json,
    ).toMatchObject({ setup: { triggerFailed: true } });
    const removed = await call(
      alice,
      "DELETE",
      `/v1/workspaces/${workspace.workspaceId}/scheduled-tasks/${otherId}`,
    );
    expect(removed.status, JSON.stringify(removed.json)).toBeLessThan(300);
    expect(await parkedRegistration(otherId)).toBe(false);
    await pumpScheduler(otherId, "registered");
    expect(await pendingRegistrations(otherId)).toBe(0);
    expect((await call(alice, "GET", `${path.replace(chat, other)}`)).json.setup).toMatchObject({
      triggerAdded: true,
      triggerTaskId: null,
      triggerFailed: false,
    });
  });

  test("a schedule refused for now stays pending, is retried, and is on once registered", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup trigger transient");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"] },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    const id = agentSetupTriggerTaskId(chat);
    const turnOn = () =>
      turnOnAndRun(workspace, alice, chat, { expectedRevision: 0, trigger }, { runNow: true });
    runStarts.length = 0;

    scheduleSyncPlan.length = 0;
    scheduleSyncPlan.push(() => "rejected");
    expect((await turnOn()).json).toMatchObject({
      triggerCreated: true,
      triggerError: null,
      setup: { triggerTaskId: id, triggerPending: true, triggerFailed: false },
    });
    // Still failing: retried later, still pending, never failed.
    await shared.admin`
      update scheduled_task_schedule_outbox set next_attempt_at = now() where task_id = ${id}`;
    const retried = await pumpScheduler(id, "rejected");
    expect(retried).toMatchObject({ synced: 1, warnings: [] });
    expect(retried.errors).toHaveLength(1);
    expect(await parkedRegistration(id)).toBe(false);
    expect(await pendingRegistrations(id)).toBe(1);
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      triggerPending: true,
      triggerFailed: false,
    });
    expect(runStarts).toEqual([]);
    // Out for days (queued long ago, deferred a minute at a time): still
    // pending, never read as a rejection.
    await shared.admin`
      update scheduled_task_schedule_outbox
      set created_at = now() - interval '3 days', next_attempt_at = now()
      where task_id = ${id}`;
    expect((await pumpScheduler(id, "rejected")).errors).toHaveLength(1);
    expect(await parkedRegistration(id)).toBe(false);
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      triggerPending: true,
      triggerFailed: false,
    });
    // It passes: registered, on, and its first run starts.
    await shared.admin`
      update scheduled_task_schedule_outbox set next_attempt_at = now() where task_id = ${id}`;
    expect((await pumpScheduler(id, "registered")).synced).toBe(1);
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      triggerTaskId: id,
      triggerPending: false,
      triggerFailed: false,
    });
    await turnOn();
    expect(runStarts.map((run) => run.taskId)).toEqual([id]);
  });

  test("racing Turn ons whose event trigger fails to register both have it, listening once", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup event trigger race");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: { kind: "event", key: "github:issues.opened" }, tools: ["linear.app"] },
    });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    const source = await call(
      alice,
      "POST",
      `/v1/workspaces/${workspace.workspaceId}/event-sources`,
      { kind: "webhook", adapter: "standard", name: "Orders", visibility: "workspace" },
      eventApp,
    );
    expect(source.status, JSON.stringify(source.json)).toBe(201);
    const eventTrigger = {
      name: "New orders",
      schedule: { type: "manual" },
      agentConfig: trigger.agentConfig,
      events: { triggers: [{ sourceId: source.json.source.id, eventTypes: ["order.created"] }] },
    };
    const turnOn = () =>
      turnOnAndRun(
        workspace,
        alice,
        chat,
        { expectedRevision: 0, trigger: eventTrigger },
        { via: eventApp },
      );

    const [failed, raced] = await raceTurnOn(turnOn, "rejected");
    const added = agentSetupTriggerTaskId(chat);
    expect(failed.status, JSON.stringify(failed.json)).toBe(200);
    expect(failed.json).toMatchObject({
      triggerCreated: true,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: added },
    });
    expect(raced.json).toMatchObject({
      triggerCreated: false,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: added },
    });
    expect(await liveTasks(workspace)).toEqual([added]);
    expect((await call(alice, "GET", path, undefined, eventApp)).json.setup).toMatchObject({
      triggerAdded: true,
      triggerTaskId: added,
    });
    // Only the trigger that stands listens for the event.
    const listening = await shared.admin<{ taskId: string }[]>`
      select t.task_id::text as "taskId" from event_triggers t
      join scheduled_tasks s on s.id = t.task_id and s.deleted_at is null
      where t.workspace_id = ${workspace.workspaceId}`;
    expect(listening).toEqual([{ taskId: added }]);

    const saved = await savedTask(added);
    const syncs = scheduleSyncs.length;
    // Registered by the scheduler, it is on, and Turn on again changes nothing.
    await shared.admin`delete from scheduled_task_schedule_outbox where task_id = ${added}`;
    const again = await turnOn();
    expect(again.json).toMatchObject({
      triggerCreated: false,
      triggerError: null,
      setup: { triggerAdded: true, triggerTaskId: added },
    });
    expect(scheduleSyncs).toHaveLength(syncs);
    expect(await savedTask(added)).toEqual(saved);
  });

  test("Turn on adds its trigger with a database pool of one connection", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup trigger pool of one");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const chat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { when: schedule, tools: ["linear.app"] },
    });
    const single = createDb(shared.appUrl, { max: 1 });
    try {
      const singleApp = createApp({ ...deps, db: single.db });
      const turnedOn = await Promise.race([
        turnOnAndRun(workspace, alice, chat, { expectedRevision: 0, trigger }, { via: singleApp }),
        Bun.sleep(15_000).then(() => ({ status: 0, json: "stalled for 15 seconds" })),
      ]);
      expect(turnedOn.status, JSON.stringify(turnedOn.json)).toBe(200);
      expect(turnedOn.json).toMatchObject({
        agentCreated: true,
        triggerCreated: true,
        triggerError: null,
        setup: { triggerAdded: true, triggerTaskId: agentSetupTriggerTaskId(chat) },
      });
      expect(await liveTasks(workspace)).toEqual([agentSetupTriggerTaskId(chat)]);
    } finally {
      await single.close().catch(() => undefined);
    }
  }, 60_000);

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

  test("an edit accepted while a Turn on adds its agent wins, and that Turn on adds nothing", async () => {
    if (!shared) return;
    const choice = { when: schedule, tools: ["linear.app"], repositories: [] };
    const linear = { connector: "linear.app", tool: "*", permission: "allow" };
    const edits: {
      what: string;
      body: Record<string, unknown>;
      plan: string | null;
      check: (agent: any, setup: any) => void;
    }[] = [
      {
        what: "access",
        body: { choice: { ...choice, tools: [] } },
        plan: null,
        check: (agent, setup) => {
          expect(setup.choice.tools).toEqual([]);
          expect(agent.toolPermissions).not.toContainEqual(linear);
        },
      },
      {
        what: "plan",
        body: { plan: "Close duplicates only." },
        plan: "Close duplicates only.",
        check: (agent, setup) => {
          expect(setup.plan).toBe("Close duplicates only.");
          expect(agent.instructions).toContain("Close duplicates only.");
        },
      },
      {
        what: "schedule",
        body: {
          choice: {
            ...choice,
            when: {
              kind: "schedule",
              cadence: { rule: { frequency: "daily" }, timeZone: "America/New_York" },
            },
          },
        },
        plan: null,
        check: (_agent, setup) => {
          expect(setup.choice.when.cadence.timeZone).toBe("America/New_York");
        },
      },
    ];
    for (const edit of edits) {
      const workspace = await freshWorkspace(`agent setup edit during turn on ${edit.what}`);
      await member(workspace, "user:alice");
      const alice = await bearer(workspace, "user:alice");
      const chat = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
      const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;

      // A Turn on reaches its agent insert with revision 0's choice; another
      // one beside it fails and reopens the choice, and the person changes it.
      const release = await holdAgentInserts(workspace.workspaceId);
      let stale: Promise<Awaited<ReturnType<typeof call>>>;
      try {
        stale = call(alice, "POST", `${path}/activate`, { expectedRevision: 0, trigger });
        await agentInsertsWaiting(1);
        expect((await call(alice, "GET", path)).json.setup.active).toBe(true);
        await reopenAsFailedTurnOn(chat);
        const edited = await call(alice, "PUT", path, { expectedRevision: 0, ...edit.body });
        expect(edited.status, `${edit.what}: ${JSON.stringify(edited.json)}`).toBe(200);
        expect(edited.json.setup.revision).toBe(1);
      } finally {
        await release();
      }
      // The edit won: the Turn on for revision 0 adds no agent and no
      // trigger, and says to read the setup again.
      const refused = await stale;
      expect(refused.status, `${edit.what}: ${JSON.stringify(refused.json)}`).toBe(409);
      expect(refused.json.error).toMatchObject({
        retryable: false,
        details: { code: "agent_setup_revision_conflict" },
      });
      const reported = await call(alice, "GET", path);
      expect(reported.json.setup).toMatchObject({
        revision: 1,
        active: false,
        agentAdded: false,
        triggerAdded: false,
      });
      expect(
        await shared.admin`select id from agents where workspace_id = ${workspace.workspaceId}`,
      ).toHaveLength(0);
      // Tried again, it reads the setup again first.
      const retried = await call(alice, "POST", `${path}/activate`, {
        expectedRevision: 0,
        trigger,
      });
      expect(retried.status).toBe(409);
      expect(retried.json.error.retryable).toBe(false);

      // Turned on at the new revision, the agent and the setup agree.
      const on = await call(alice, "POST", `${path}/activate`, {
        expectedRevision: 1,
        trigger,
        ...(edit.plan ? { plan: edit.plan } : {}),
      });
      expect(on.status, `${edit.what}: ${JSON.stringify(on.json)}`).toBe(200);
      expect(on.json).toMatchObject({
        agentCreated: true,
        triggerCreated: true,
        setup: { revision: 1, active: true, agentAdded: true, triggerAdded: true },
      });
      edit.check(on.json.agent, on.json.setup);
    }
  }, 120_000);

  test("Turn ons at once, or one behind a newer revision, agree on one agent from the newest choice", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup turn ons at once");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const choice = { when: schedule, tools: ["linear.app"], repositories: [] };
    const linear = { connector: "linear.app", tool: "*", permission: "allow" };

    // Two at once, both held at the agent insert: one agent, one trigger.
    const both = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    const bothPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${both}/agent-setup`;
    let release = await holdAgentInserts(workspace.workspaceId);
    let pressed: Promise<Awaited<ReturnType<typeof call>>>[];
    try {
      pressed = [0, 1].map(() =>
        call(alice, "POST", `${bothPath}/activate`, { expectedRevision: 0, trigger }),
      );
      await agentInsertsWaiting(2);
    } finally {
      await release();
    }
    const results = await Promise.all(pressed);
    for (const result of results) expect(result.status, JSON.stringify(result.json)).toBe(200);
    expect(results.map((result) => result.json.agentCreated).sort()).toEqual([false, true]);
    expect((await call(alice, "GET", bothPath)).json.setup).toMatchObject({
      revision: 0,
      active: true,
      agentAdded: true,
      triggerAdded: true,
    });
    expect(
      await shared.admin`select id from scheduled_tasks where workspace_id = ${workspace.workspaceId}`,
    ).toHaveLength(1);

    // A Turn on for revision 0 and one for revision 1, after the choice was
    // reopened and changed, wait at the insert: whichever goes first, only
    // revision 1's agent and trigger are added.
    const behind = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    const behindPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${behind}/agent-setup`;
    release = await holdAgentInserts(workspace.workspaceId);
    let stale: Promise<Awaited<ReturnType<typeof call>>>;
    let current: Promise<Awaited<ReturnType<typeof call>>>;
    try {
      stale = call(alice, "POST", `${behindPath}/activate`, { expectedRevision: 0, trigger });
      await agentInsertsWaiting(1);
      await reopenAsFailedTurnOn(behind);
      const edited = await call(alice, "PUT", behindPath, {
        expectedRevision: 0,
        choice: { ...choice, tools: [] },
      });
      expect(edited.status, JSON.stringify(edited.json)).toBe(200);
      current = call(alice, "POST", `${behindPath}/activate`, { expectedRevision: 1, trigger });
      await agentInsertsWaiting(2);
    } finally {
      await release();
    }
    const [staleResult, currentResult] = await Promise.all([stale, current]);
    expect(staleResult.status, JSON.stringify(staleResult.json)).toBe(409);
    expect(staleResult.json.error.details.code).toBe("agent_setup_revision_conflict");
    expect(currentResult.status, JSON.stringify(currentResult.json)).toBe(200);
    expect(currentResult.json.agent.toolPermissions).not.toContainEqual(linear);
    const reported = (await call(alice, "GET", behindPath)).json.setup;
    expect(reported).toMatchObject({
      revision: 1,
      active: true,
      agentAdded: true,
      triggerAdded: true,
      choice: { tools: [] },
    });
    const behindTasks = await shared.admin<{ id: string }[]>`
      select id::text from scheduled_tasks
      where workspace_id = ${workspace.workspaceId} and id = ${reported.triggerTaskId}`;
    expect(behindTasks).toHaveLength(1);
    expect(
      await shared.admin`select id from scheduled_tasks where workspace_id = ${workspace.workspaceId}`,
    ).toHaveLength(2);
    // Again, at the newest revision: the same agent and trigger.
    const again = await call(alice, "POST", `${behindPath}/activate`, {
      expectedRevision: 1,
      trigger,
    });
    expect(again.status, JSON.stringify(again.json)).toBe(200);
    expect(again.json).toMatchObject({ agentCreated: false, triggerCreated: false });

    // Behind a revision that another Turn on has already noted as added: the
    // stale one says the setup changed, not that its agent was removed.
    const overtaken = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    const overtakenPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${overtaken}/agent-setup`;
    release = await holdAgentInserts(workspace.workspaceId);
    let overtakenStale: Promise<Awaited<ReturnType<typeof call>>>;
    try {
      overtakenStale = call(alice, "POST", `${overtakenPath}/activate`, {
        expectedRevision: 0,
        trigger,
      });
      await agentInsertsWaiting(1);
      await reopenAsFailedTurnOn(overtaken);
      const edited = await call(alice, "PUT", overtakenPath, {
        expectedRevision: 0,
        choice: { ...choice, tools: [] },
      });
      expect(edited.status, JSON.stringify(edited.json)).toBe(200);
      // What a Turn on at revision 1 notes with its agent.
      await shared.admin`
        update sessions
        set metadata = jsonb_set(metadata, '{agentSetup}',
          (metadata -> 'agentSetup') || '{"agentAdded": true, "activatedRevision": 1}'::jsonb)
        where id = ${overtaken}`;
    } finally {
      await release();
    }
    const overtakenResult = await overtakenStale;
    expect(overtakenResult.status, JSON.stringify(overtakenResult.json)).toBe(409);
    expect(overtakenResult.json.error.details.code).toBe("agent_setup_revision_conflict");

    // Reopened by a view that failed, but not changed: the Turn on still
    // adds its agent, and open views hear of it. Here in an Only me chat.
    const reopened = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice: { ...choice, when: { kind: "manual" } },
    });
    const [membership] = await shared.admin<{ id: string }[]>`
      select id::text from organization_memberships
      where account_id = ${workspace.accountId} and subject_id = 'user:alice'`;
    await shared.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set visibility = 'user_private', owner_subject_id = 'user:alice',
        owner_organization_membership_id = ${membership!.id} where id = ${reopened}`;
    });
    const reopenedPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${reopened}/agent-setup`;
    const changes = async () =>
      (
        await shared!.admin<{ count: number }[]>`
          select count(*)::int as count from session_events
          where session_id = ${reopened} and type = 'session.agent_setup.changed'`
      )[0]!.count;
    release = await holdAgentInserts(workspace.workspaceId);
    let resumed: Promise<Awaited<ReturnType<typeof call>>>;
    let changesBefore: number;
    try {
      resumed = call(alice, "POST", `${reopenedPath}/activate`, { expectedRevision: 0 });
      await agentInsertsWaiting(1);
      await reopenAsFailedTurnOn(reopened);
      changesBefore = await changes();
    } finally {
      await release();
    }
    const resumedResult = await resumed;
    expect(resumedResult.status, JSON.stringify(resumedResult.json)).toBe(200);
    expect(resumedResult.json).toMatchObject({
      agentCreated: true,
      setup: { revision: 0, active: true, agentAdded: true },
    });
    expect((await call(alice, "GET", reopenedPath)).json.setup).toMatchObject({
      revision: 0,
      active: true,
      agentAdded: true,
    });
    expect(await changes()).toBeGreaterThan(changesBefore);
  }, 120_000);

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

  test("a plan is saved on its own, kept by other saves and reaches Instructions only as turned on", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup plan");
    // People with accounts, so an app action can run as them.
    const [aliceId, bobId] = [crypto.randomUUID(), crypto.randomUUID()];
    for (const id of [aliceId, bobId]) {
      await shared.admin`insert into auth_users (id, name, email, email_verified)
        values (${id}, ${id}, ${`${id}@example.test`}, true)`;
      await member(workspace, `user:${id}`);
      await shared.admin`update workspace_memberships set role = 'member',
        permissions = ${shared.admin.json(PERSON)}
        where workspace_id = ${workspace.workspaceId} and subject_id = ${`user:${id}`}`;
    }
    const alice = await bearer(workspace, `user:${aliceId}`);
    const bob = await bearer(workspace, `user:${bobId}`);
    const triage = agentTemplateByKey("triage")!;
    const choice = { when: { kind: "manual" }, tools: ["linear.app"], scope: "the API" };
    const chat = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    const first = await call(alice, "GET", path);
    expect(first.json.setup.plan).toBeNull();

    // The person saves a plan with the setup's own PUT, here through an app
    // action from another of their chats, with only the plan: the choice
    // stays. Someone else can't, that way either. (The setup chat itself
    // saves with agent_setup_plan_save, below.)
    const asPerson = async (subjectId: string, body: Record<string, unknown>) => {
      const result = await callOrganizationAction(
        {
          caller: {
            kind: "person",
            accountId: workspace.accountId,
            subjectId,
            access: {
              preset: "custom",
              permissions: PERSON,
              workspaceScope: { kind: "selected", workspaceIds: [workspace.workspaceId] },
            },
          },
          origin: "http://opengeni.test",
          dispatch: async (request) => await app.fetch(request),
        },
        {
          id: "PUT /v1/workspaces/:workspaceId/sessions/:sessionId/agent-setup",
          pathParameters: { workspaceId: workspace.workspaceId, sessionId: chat },
          query: {},
          body,
        },
      );
      return JSON.parse((result.content[0] as { text: string }).text) as {
        status: number;
        body: any;
      };
    };
    const refused = await asPerson(`user:${bobId}`, { expectedRevision: 0, plan: "Other." });
    expect(refused.status).toBe(403);
    expect(refused.body.error.message).toBe(
      "Only the person who started this setup can change it or turn it on.",
    );
    const planned = await asPerson(`user:${aliceId}`, {
      expectedRevision: 0,
      plan: "  Label new issues first.\nThen close duplicates.  ",
    });
    expect(planned.status, JSON.stringify(planned.body)).toBe(200);
    expect(planned.body.setup).toMatchObject({
      revision: 1,
      plan: "Label new issues first.\nThen close duplicates.",
      choice: first.json.setup.choice,
    });
    // A save of the choice alone (any client that predates plans) keeps the plan.
    const chosen = await call(alice, "PUT", path, {
      expectedRevision: 1,
      choice: { ...choice, tools: ["linear.app", "github.com"] },
    });
    expect(chosen.status, JSON.stringify(chosen.json)).toBe(200);
    expect(chosen.json.setup).toMatchObject({
      revision: 2,
      plan: "Label new issues first.\nThen close duplicates.",
      choice: { tools: ["linear.app", "github.com"] },
    });
    // Stale, too long, or from someone else: refused, nothing changes.
    expect((await call(alice, "PUT", path, { expectedRevision: 1, plan: "Other." })).status).toBe(
      409,
    );
    expect(
      (await call(alice, "PUT", path, { expectedRevision: 2, plan: "p".repeat(1_001) })).status,
    ).toBe(400);
    expect((await call(bob, "PUT", path, { expectedRevision: 2, plan: "Other." })).status).toBe(
      403,
    );
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      revision: 2,
      plan: "Label new issues first.\nThen close duplicates.",
    });

    // The person reviewed revision 2; a plan saved after that makes that Turn on stale.
    const replanned = await call(alice, "PUT", path, {
      expectedRevision: 2,
      plan: "Close duplicates only.",
    });
    expect(replanned.json.setup.revision).toBe(3);
    const stale = await call(alice, "POST", `${path}/activate`, {
      expectedRevision: 2,
      plan: "Label new issues first.\nThen close duplicates.",
    });
    expect(stale.status).toBe(409);
    expect(stale.json.error.details.code).toBe("agent_setup_revision_conflict");
    // A view that shows no plan, or another one, can't turn it on either.
    for (const plan of [undefined, null, "Label new issues first.\nThen close duplicates."]) {
      const unseen = await call(alice, "POST", `${path}/activate`, {
        expectedRevision: 3,
        ...(plan === undefined ? {} : { plan }),
      });
      expect(unseen.status).toBe(409);
      expect(unseen.json.error.details.code).toBe("agent_setup_revision_conflict");
    }
    expect((await call(alice, "GET", path)).json.setup.active).toBe(false);

    const on = await call(alice, "POST", `${path}/activate`, {
      expectedRevision: 3,
      plan: "Close duplicates only.",
    });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    expect(on.json.setup.plan).toBe("Close duplicates only.");
    expect(on.json.agent.instructions).toBe(
      agentSetupInstructions(triage.instructions, "the API", null, "Close duplicates only."),
    );
    expect(on.json.agent.instructions).toEndWith(
      "\n\nWhat to look at: the API\n\nPlan agreed at setup (the rules above come first):\nClose duplicates only.",
    );
    // Once on, the plan is fixed like the choice.
    const after = await call(alice, "PUT", path, { expectedRevision: 3, plan: "Something else." });
    expect(after.status).toBe(409);
    expect(after.json.error.details.code).toBe("agent_setup_already_on");
    // Turn on again (as when its trigger failed) finds the same agent.
    const again = await call(alice, "POST", `${path}/activate`, {
      expectedRevision: 3,
      plan: "Close duplicates only.",
    });
    expect(again.status, JSON.stringify(again.json)).toBe(200);
    expect(again.json.agentCreated).toBe(false);
    // Once fixed, the plan can't change: a later call (a trigger retried,
    // another view) needn't name it, and still adds nothing.
    for (const plan of [undefined, null, "Other."]) {
      const later = await call(alice, "POST", `${path}/activate`, {
        expectedRevision: 3,
        ...(plan === undefined ? {} : { plan }),
      });
      expect(later.status, JSON.stringify(later.json)).toBe(200);
      expect(later.json).toMatchObject({
        agentCreated: false,
        setup: { plan: "Close duplicates only." },
      });
    }
    // Plain text only.
    expect(
      (await call(alice, "PUT", path, { expectedRevision: 3, plan: "Close\u0000 duplicates." }))
        .status,
    ).toBe(400);

    // Cleared (null or empty), it adds nothing.
    const other = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    const otherPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${other}/agent-setup`;
    expect(
      (await call(alice, "PUT", otherPath, { expectedRevision: 0, plan: "A plan." })).json.setup
        .plan,
    ).toBe("A plan.");
    const cleared = await call(alice, "PUT", otherPath, { expectedRevision: 1, plan: "  " });
    expect(cleared.json.setup.plan).toBeNull();
    expect(
      (await call(alice, "PUT", otherPath, { expectedRevision: 2, plan: "Again." })).json.setup
        .plan,
    ).toBe("Again.");
    // A choice with `posts` but no plan keeps the plan.
    const withPosts = await call(alice, "PUT", otherPath, {
      expectedRevision: 3,
      choice: { ...choice, posts: null },
    });
    expect(withPosts.json.setup).toMatchObject({ revision: 4, plan: "Again." });
    for (const [revision, plan] of [
      [4, null],
      [5, ""],
    ] as const) {
      const none = await call(alice, "PUT", otherPath, { expectedRevision: revision, plan });
      expect(none.status, JSON.stringify(none.json)).toBe(200);
      expect(none.json.setup).toMatchObject({ revision: revision + 1, plan: null });
    }
    // A save of nothing changes nothing.
    const empty = await call(alice, "PUT", otherPath, { expectedRevision: 6 });
    expect(empty.status).toBe(400);
    expect((await call(alice, "GET", otherPath)).json.setup.revision).toBe(6);
    // A described agent's chat adds its agent itself: no plan to keep.
    const described = await setupChat(workspace, alice, { v: 1, describe: "An agent", choice });
    const describedPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${described}/agent-setup`;
    const describedPlan = await call(alice, "PUT", describedPath, {
      expectedRevision: 0,
      plan: "A plan.",
    });
    expect(describedPlan.status).toBe(422);
    expect(describedPlan.json.error.details.code).toBe("agent_setup_not_ready_made");
    expect(
      (await call(alice, "PUT", describedPath, { expectedRevision: 0, plan: null })).status,
    ).toBe(200);
    const plain = await call(alice, "POST", `${otherPath}/activate`, {
      expectedRevision: 6,
      plan: null,
      name: "Triage without a plan",
    });
    expect(plain.status, JSON.stringify(plain.json)).toBe(200);
    expect(plain.json.agent.instructions).toBe(
      agentSetupInstructions(triage.instructions, "the API"),
    );
  });

  test("the setup chat's tool saves a plan only the person turns on", async () => {
    if (!shared) return;
    const workspace = await freshWorkspace("agent setup plan tool");
    await member(workspace, "user:alice");
    const alice = await bearer(workspace, "user:alice");
    const triage = agentTemplateByKey("triage")!;
    const choice = { when: { kind: "manual" }, tools: ["linear.app"], scope: "the API" };
    const chat = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    const described = await setupChat(workspace, alice, {
      v: 1,
      describe: "Watch the support queue",
      choice,
    });
    const plainChat = await call(
      alice,
      "POST",
      `/v1/workspaces/${workspace.workspaceId}/sessions`,
      {
        initialMessage: "Hello",
        model: "scripted-model",
      },
    );
    const path = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/agent-setup`;
    // The chat's own agent, through the tool its chat lists.
    const tool = (sessionId: string) => {
      const server = buildOpenGeniMcpServer(
        deps,
        {
          ...workspace,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read", "sessions:create", "sessions:read"],
          metadata: { delegated: true, sessionId, firstPartyMcpTools: [] },
        },
        { setupChat: true },
      ) as unknown as {
        _registeredTools: Record<
          string,
          { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[] }> }
        >;
      };
      return async (plan: string | null, revision?: number) =>
        JSON.parse(
          (
            await server._registeredTools.agent_setup_plan_save!.handler(
              revision === undefined ? { plan } : { plan, revision },
              {},
            )
          ).content[0]!.text,
        ) as { plan: string | null; revision: number };
    };
    const save = tool(chat);
    const changes = async () =>
      (
        await shared!.admin<{ count: number }[]>`
          select count(*)::int as count from session_events
          where session_id = ${chat} and type = 'session.agent_setup.changed'`
      )[0]!.count;

    // Which chats list it: a ready-made agent's setup only.
    const kind = async (sessionId: string, scope: Workspace = workspace) =>
      isAgentSetupChat(await sessionToolFacts(client.db, { ...scope, sessionId }));
    expect(await kind(chat)).toBe(true);
    expect(await kind(described)).toBe(false);
    expect(await kind(plainChat.json.id)).toBe(false);
    expect(await kind(chat, await freshWorkspace("elsewhere"))).toBe(false);
    // A chat an agent started, with the same setup record, isn't one.
    const childChat = (
      await withSessionRlsActorContext({ subjectId: "user:alice" }, () =>
        createSession(client.db, {
          accountId: workspace.accountId,
          workspaceId: workspace.workspaceId,
          parentSessionId: chat,
          initialMessage: "Set up an agent",
          resources: [],
          metadata: { agentSetup: { v: 1, templateKey: "triage", choice } },
          createdBy: { kind: "subject", subjectId: "user:alice" },
          subjectId: "user:alice",
          model: "scripted-model",
          reasoningEffort: "medium",
          latencyMode: "standard",
          sandboxBackend: "none",
        }),
      )
    ).id;
    expect(await kind(childChat)).toBe(false);
    await expect(tool(childChat)("A plan.")).rejects.toThrow("isn't a ready-made agent's setup");

    // Saving changes only the plan, at the next revision, and tells open views.
    const reviewed = (await call(alice, "GET", path)).json.setup;
    expect(await save("  Label new issues first.  ")).toEqual({
      plan: "Label new issues first.",
      revision: 1,
    });
    expect(await changes()).toBe(1);
    const read = (await call(alice, "GET", path)).json.setup;
    expect(read).toMatchObject({ revision: 1, plan: "Label new issues first.", active: false });
    expect(read.choice).toEqual(reviewed.choice);
    // A Turn on from the view before the save is refused: the person hasn't seen it.
    const stale = await call(alice, "POST", `${path}/activate`, { expectedRevision: 0 });
    expect(stale.status).toBe(409);
    expect(stale.json.error.details.code).toBe("agent_setup_revision_conflict");
    expect((await call(alice, "GET", path)).json.setup.active).toBe(false);
    // Null removes it; saving again replaces it.
    expect(await save(null)).toEqual({ plan: null, revision: 2 });
    expect(await save("")).toEqual({ plan: null, revision: 3 });
    expect(await save("Close duplicates only.")).toEqual({
      plan: "Close duplicates only.",
      revision: 4,
    });
    // A save by the person meanwhile keeps the plan. It took Linear away, and
    // a call it can't place in a turn counts as from before: the plan is
    // refused until it names the revision it was written for.
    const chosen = await call(alice, "PUT", path, {
      expectedRevision: 4,
      choice: { ...choice, tools: ["github.com"] },
    });
    expect(chosen.json.setup).toMatchObject({ revision: 5, plan: "Close duplicates only." });
    await expect(save("Close duplicates, then label.")).rejects.toThrow("with revision 5");
    expect(await save("Close duplicates, then label.", 5)).toEqual({
      plan: "Close duplicates, then label.",
      revision: 6,
    });
    expect((await call(alice, "GET", path)).json.setup.choice.tools).toEqual(["github.com"]);

    // The tool never turns the agent on; the person does, naming the plan they saw.
    expect(
      await shared.admin`select 1 from agents where workspace_id = ${workspace.workspaceId}`,
    ).toHaveLength(0);
    const on = await call(alice, "POST", `${path}/activate`, {
      expectedRevision: 6,
      plan: "Close duplicates, then label.",
    });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    expect(on.json.agent.instructions).toBe(
      agentSetupInstructions(triage.instructions, "the API", null, "Close duplicates, then label."),
    );
    // Once on, the tool refuses and nothing changes.
    await expect(save("Something else.")).rejects.toThrow("The agent is on");
    expect((await call(alice, "GET", path)).json.setup).toMatchObject({
      revision: 6,
      plan: "Close duplicates, then label.",
    });
    // Each sign of on refuses alone: fixed before its agent is added, or an
    // agent added that the setup hasn't noted yet.
    const fixedChat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice,
      revision: 2,
      activatedRevision: 2,
    });
    await expect(tool(fixedChat)("A plan.")).rejects.toThrow("The agent is on");
    const addedChat = await setupChat(workspace, alice, {
      v: 1,
      templateKey: "triage",
      choice,
      agentAdded: true,
    });
    await expect(tool(addedChat)("A plan.")).rejects.toThrow("The agent is on");
    const pendingChat = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    await createAgent(client.db, workspace, {
      id: agentSetupAgentId(pendingChat),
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
      sourceSessionId: pendingChat,
      createdBySubjectId: "user:alice",
      maxPerWorkspace: 100,
    });
    await expect(tool(pendingChat)("A plan.")).rejects.toThrow("The agent is on");
    for (const sessionId of [fixedChat, addedChat, pendingChat]) {
      const [row] = await shared.admin<{ plan: unknown }[]>`
        select metadata -> 'agentSetup' -> 'plan' as plan from sessions where id = ${sessionId}`;
      expect(row!.plan).toBeNull();
    }

    // A save by the person between the tool's read and its own.
    const racedSave = async (putBody: Record<string, unknown>) => {
      const racedChat = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
      const racedPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${racedChat}/agent-setup`;
      let transactions = 0;
      const outside = AsyncLocalStorage.snapshot();
      let interleave: (() => Promise<void>) | null = async () => {
        const put = await call(alice, "PUT", racedPath, { expectedRevision: 0, ...putBody });
        expect(put.status, JSON.stringify(put.json)).toBe(200);
      };
      const racedDeps = {
        ...deps,
        db: new Proxy(deps.db, {
          get(target, property, receiver) {
            const value = Reflect.get(target, property, receiver);
            if (property !== "transaction" || typeof value !== "function") return value;
            return async (...args: unknown[]) => {
              transactions += 1;
              // The tool's access is checked, it has read the setup, and now asks
              // whether the agent exists.
              if (transactions === 3) {
                const run = interleave;
                interleave = null;
                if (run) await outside(run);
              }
              return await value.apply(target, args);
            };
          },
        }),
      } as ApiRouteDeps;
      const racedServer = buildOpenGeniMcpServer(
        racedDeps,
        {
          ...workspace,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read", "sessions:create", "sessions:read"],
          metadata: { delegated: true, sessionId: racedChat, firstPartyMcpTools: [] },
        },
        { setupChat: true },
      ) as unknown as {
        _registeredTools: Record<
          string,
          { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[] }> }
        >;
      };
      const saved = racedServer._registeredTools
        .agent_setup_plan_save!.handler({ plan: "Raced." }, {})
        .then((result) => JSON.parse(result.content[0]!.text) as unknown);
      return { saved, racedPath, ran: () => interleave === null };
    };
    // The person saved the same choices again: the tool reads again and
    // saves on top; it never overwrites the newer setup.
    const sameRace = await racedSave({ choice });
    expect(await sameRace.saved).toEqual({ plan: "Raced.", revision: 2 });
    expect(sameRace.ran()).toBe(true);
    const racedPath = sameRace.racedPath;
    // The person took away Linear (removed, or swapped for GitHub) while the
    // plan stayed none: a plan written for the old choices may count on it,
    // so the tool saves nothing and names their choices now. Adding a tool
    // takes nothing away, so the plan still saves on top.
    for (const tools of [[], ["github.com"]]) {
      const choiceRace = await racedSave({ choice: { ...choice, tools }, plan: null });
      await expect(choiceRace.saved).rejects.toThrow(
        "changed the setup since this plan was written",
      );
      await expect(choiceRace.saved).rejects.toThrow(`"tools":${JSON.stringify(tools)}`);
      expect(choiceRace.ran()).toBe(true);
      expect((await call(alice, "GET", choiceRace.racedPath)).json.setup).toMatchObject({
        revision: 1,
        plan: null,
        choice: { tools },
      });
    }
    const addRace = await racedSave({ choice: { ...choice, tools: ["linear.app", "github.com"] } });
    expect(await addRace.saved).toEqual({ plan: "Raced.", revision: 2 });

    // The person takes away Linear before the chat's call but after its turn
    // began (what it wrote the plan from): the plan isn't saved, on a second
    // try either, until it names the revision a rewritten plan fits.
    const turnChat = await setupChat(workspace, alice, { v: 1, templateKey: "triage", choice });
    const turnPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${turnChat}/agent-setup`;
    // The chat's first turn, as a worker runs it.
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, workspace.workspaceId, {
      sessionId: turnChat,
      workflowId: `session-${turnChat}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error("the chat's turn was not claimed");
    const inTurn = (args: Record<string, unknown>) => {
      const server = buildOpenGeniMcpServer(
        deps,
        {
          ...workspace,
          subjectId: "worker:first-party-mcp",
          permissions: ["workspace:read", "sessions:create", "sessions:read"],
          principalKind: "agent_attempt",
          metadata: {
            delegated: true,
            sessionId: turnChat,
            firstPartyMcpTools: [],
            turnId: claimed.turn.id,
            attemptId,
            executionGeneration: claimed.turn.executionGeneration,
          },
        },
        { setupChat: true },
      ) as unknown as {
        _registeredTools: Record<
          string,
          { handler: (args: unknown, extra: unknown) => Promise<{ content: { text: string }[] }> }
        >;
      };
      return server._registeredTools
        .agent_setup_plan_save!.handler(args, {})
        .then((result) => JSON.parse(result.content[0]!.text) as unknown);
    };
    const accessRemovedAt = async () =>
      (
        await shared!.admin<{ at: unknown }[]>`
          select metadata -> 'agentSetup' -> 'accessRemovedAt' as at from sessions
          where id = ${turnChat}::uuid`
      )[0]!.at;
    // Adding takes nothing away: no mark, and the plan saves.
    const added = await call(alice, "PUT", turnPath, {
      expectedRevision: 0,
      choice: { ...choice, tools: ["linear.app", "github.com"] },
    });
    expect(added.status, JSON.stringify(added.json)).toBe(200);
    expect(await accessRemovedAt()).toBeNull();
    expect(await inTurn({ plan: "Triage in Linear." })).toEqual({
      plan: "Triage in Linear.",
      revision: 2,
    });
    const removed = await call(alice, "PUT", turnPath, {
      expectedRevision: 2,
      choice: { ...choice, tools: ["github.com"] },
      plan: null,
    });
    expect(removed.status, JSON.stringify(removed.json)).toBe(200);
    expect(typeof (await accessRemovedAt())).toBe("number");
    for (let tries = 0; tries < 2; tries += 1) {
      await expect(inTurn({ plan: "Triage in Linear." })).rejects.toThrow(
        /changed the setup since this plan was written, so it wasn't saved\. Their choices now: \{.*"tools":\["github\.com"\]/,
      );
    }
    await expect(inTurn({ plan: "Triage in Linear.", revision: 2 })).rejects.toThrow(
      "with revision 3",
    );
    expect((await call(alice, "GET", turnPath)).json.setup).toMatchObject({
      revision: 3,
      plan: null,
    });
    expect(await inTurn({ plan: "Triage in GitHub.", revision: 3 })).toEqual({
      plan: "Triage in GitHub.",
      revision: 4,
    });
    // A turn that began after the change (its "Changed:" message) saves as usual.
    await shared.admin`
      update session_turns set created_at = clock_timestamp() + interval '1 second'
      where id = ${claimed.turn.id}::uuid`;
    expect(await inTurn({ plan: "Triage issues in GitHub." })).toEqual({
      plan: "Triage issues in GitHub.",
      revision: 5,
    });
    // The person changed the plan itself: the tool refuses rather than replace it.
    const planRace = await racedSave({ plan: "The person's plan." });
    await expect(planRace.saved).rejects.toThrow("The person changed the plan meanwhile");
    expect(planRace.ran()).toBe(true);
    expect((await call(alice, "GET", planRace.racedPath)).json.setup).toMatchObject({
      revision: 1,
      plan: "The person's plan.",
    });
    expect((await call(alice, "GET", racedPath)).json.setup).toMatchObject({
      revision: 2,
      plan: "Raced.",
      choice: { tools: ["linear.app"] },
    });

    // Outside a ready-made agent's setup, it refuses.
    for (const other of [described, plainChat.json.id as string]) {
      await expect(tool(other)("A plan.")).rejects.toThrow("isn't a ready-made agent's setup");
    }
    const describedSetup = await shared.admin<{ agent_setup: Record<string, unknown> }[]>`
      select metadata -> 'agentSetup' as agent_setup from sessions where id = ${described}`;
    expect(describedSetup[0]!.agent_setup.plan).toBeUndefined();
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

    // Asked for automations only: nothing is left once they're removed, so
    // the ready-made setup chat isn't created, rather than keeping them.
    const automationsOnly: Permission[] = ["scheduled_tasks:manage", "scheduled_tasks:run"];
    const sessionsBefore = (
      await shared!.admin<{ n: number }[]>`
        select count(*)::int as n from sessions where workspace_id = ${workspace.workspaceId}`
    )[0]!.n;
    const refused = await call(alice, "POST", `/v1/workspaces/${workspace.workspaceId}/sessions`, {
      initialMessage: "Set up an agent",
      model: "scripted-model",
      metadata: { agentSetup: { v: 1, templateKey: "triage", choice } },
      firstPartyMcpPermissions: automationsOnly,
    });
    expect(refused.status, JSON.stringify(refused.json)).toBe(422);
    expect(JSON.stringify(refused.json)).toContain("can't use automation permissions");
    expect(
      (
        await shared!.admin<{ n: number }[]>`
          select count(*)::int as n from sessions where workspace_id = ${workspace.workspaceId}`
      )[0]!.n,
    ).toBe(sessionsBefore);
    // A setup described in words, which this doesn't apply to, keeps them.
    const describedWithAutomations = await call(
      alice,
      "POST",
      `/v1/workspaces/${workspace.workspaceId}/sessions`,
      {
        initialMessage: "Set up an agent",
        model: "scripted-model",
        metadata: { agentSetup: { v: 1, describe: "Watch the support queue", choice } },
        firstPartyMcpPermissions: automationsOnly,
      },
    );
    expect(describedWithAutomations.status, JSON.stringify(describedWithAutomations.json)).toBe(
      202,
    );
    expect((await permissions(describedWithAutomations.json.id))?.sort()).toEqual(
      [...automationsOnly].sort(),
    );

    // workspace:admin implies automations, so a ready-made setup chat drops
    // it too.
    const aliceAdmin = `Bearer ${await signDelegatedAccessToken(DELEGATION_SECRET, {
      ...workspace,
      subjectId: "user:alice",
      subjectLabel: "user:alice",
      permissions: [...PERSON, "workspace:admin"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3_600,
    })}`;
    const withAdmin = await call(
      aliceAdmin,
      "POST",
      `/v1/workspaces/${workspace.workspaceId}/sessions`,
      {
        initialMessage: "Set up an agent",
        model: "scripted-model",
        metadata: { agentSetup: { v: 1, templateKey: "triage", choice } },
        firstPartyMcpPermissions: ["workspace:read", "workspace:admin"],
      },
    );
    expect(withAdmin.status, JSON.stringify(withAdmin.json)).toBe(202);
    expect(await permissions(withAdmin.json.id)).toEqual(["workspace:read"]);

    // Nor does it gain them when its set is changed later.
    const policyPath = `/v1/workspaces/${workspace.workspaceId}/sessions/${chat}/tool-policy`;
    const policyVersion = async () =>
      (
        await shared!.admin<{ version: number }[]>`
          select tool_policy_version as version from sessions where id = ${chat}`
      )[0]!.version;
    const widened = await call(aliceAdmin, "PUT", policyPath, {
      mode: "workspace_default",
      excludedMcpServerIds: [],
      firstPartyMcpPermissions: [
        ...setupPermissions!,
        "scheduled_tasks:manage",
        "scheduled_tasks:run",
        "workspace:admin",
      ],
      expectedVersion: await policyVersion(),
    });
    expect(widened.status, JSON.stringify(widened.json)).toBe(200);
    expect((await permissions(chat))?.sort()).toEqual([...setupPermissions!].sort());
    const onlyAutomations = await call(aliceAdmin, "PUT", policyPath, {
      mode: "workspace_default",
      excludedMcpServerIds: [],
      firstPartyMcpPermissions: automationsOnly,
      expectedVersion: await policyVersion(),
    });
    expect(onlyAutomations.status, JSON.stringify(onlyAutomations.json)).toBe(422);
    expect(JSON.stringify(onlyAutomations.json)).toContain("can't use automation permissions");
    expect((await permissions(chat))?.sort()).toEqual([...setupPermissions!].sort());
  });
});
