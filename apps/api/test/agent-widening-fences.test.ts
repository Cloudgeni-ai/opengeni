import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  signDelegatedAccessToken,
  resolveAgentConfig,
  type AttemptToolCatalog,
  type FirstPartyMcpToolName,
  type Permission,
  type ResolvedAgentConfig,
} from "@opengeni/contracts";
import { digestAttemptToolCatalog } from "@opengeni/codemode";
import {
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getScheduledTaskCreatorPolicy,
  getSession,
  initializeSessionStartAtomically,
  applySessionTurnSettlement,
  persistAttemptToolCatalog,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "@opengeni/db";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import type { AccessGrantAuthorization } from "@opengeni/core";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { Hono } from "hono";
import { createApp } from "../src/app";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import { registerSessionRoutes } from "../src/routes/sessions";

const SECRET = "agent-widening-fence-test-secret";
const ENVIRONMENTS_ENCRYPTION_KEY = Buffer.alloc(32, 41).toString("base64");
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const AGENT_PERMISSIONS: Permission[] = [
  "sessions:create",
  "sessions:read",
  "sessions:control",
  "goals:manage",
  "scheduled_tasks:manage",
  "workspace:read",
];

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

setDefaultTimeout(60_000);

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-agent-widening-fences");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error("PostgreSQL test database unavailable while OPENGENI_REQUIRE_REAL_DB=1");
    }
    available = false;
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

type Grant = Awaited<ReturnType<typeof bootstrapWorkspace>>["workspaceGrants"][number];
type Attempt = {
  sessionId: string;
  turnId: string;
  attemptId: string;
  executionGeneration: number;
};

function settings(overrides: Parameters<typeof testSettings>[0] = {}) {
  return testSettings({
    productAccessMode: "managed",
    delegationSecret: SECRET,
    environmentsEncryptionKey: ENVIRONMENTS_ENCRYPTION_KEY,
    sandboxBackend: "none",
    ...overrides,
  });
}

function routeDeps(): ApiRouteDeps {
  const noop = async () => undefined;
  return {
    settings: settings(),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
      deleteScheduledTaskSchedule: noop,
      triggerScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    githubStateSecret: "test",
    objectStorage: null,
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({}) as never,
  } as unknown as ApiRouteDeps;
}

function sessionRoutesApp(): Hono {
  const app = new Hono();
  registerSessionRoutes(app, routeDeps());
  return app;
}

async function fixture() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "agent-widening-test",
    accountExternalId: `account-${suffix}`,
    accountName: "Agent widening fences",
    workspaceExternalSource: "agent-widening-test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Agent widening fences",
    subjectId: `user:${suffix}`,
  });
  return access.workspaceGrants[0]!;
}

async function narrowedRootSession(
  grant: Grant,
  firstPartyMcpTools: FirstPartyMcpToolName[],
  firstPartyMcpPermissions: Permission[] | null = null,
) {
  return await createSession(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    initialMessage: "narrowed root",
    resources: [],
    tools: [],
    metadata: {},
    // A child inherits its parent's model, which must be admissible.
    model: settings().openaiModel,
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    firstPartyMcpTools,
    firstPartyMcpPermissions,
    createdBy: { kind: "subject", subjectId: grant.subjectId, label: "Test owner" },
    createdByContext: {},
  });
}

/** Claim a live attempt on the session's initial turn the way the worker does. */
async function liveAttempt(
  grant: Grant,
  sessionId: string,
  initialTimeZone?: string,
): Promise<Attempt> {
  const started = await initializeSessionStartAtomically(client.db, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    sessionId,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
    ...(initialTimeZone ? { initialTimeZone } : {}),
  });
  if (!started.turn) throw new Error("test session did not create an initial turn");
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("test attempt was not claimed");
  return {
    sessionId,
    turnId: claimed.turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
}

async function agentBearer(
  grant: Grant,
  attempt: Attempt,
  firstPartyMcpTools: FirstPartyMcpToolName[],
  permissions: Permission[] = AGENT_PERMISSIONS,
): Promise<string> {
  return `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: "worker:first-party-mcp",
    permissions,
    principalKind: "agent_attempt",
    sessionId: attempt.sessionId,
    turnId: attempt.turnId,
    attemptId: attempt.attemptId,
    executionGeneration: attempt.executionGeneration,
    firstPartyMcpTools,
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
}

async function humanBearer(grant: Grant): Promise<string> {
  return `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: grant.subjectId,
    permissions: ["sessions:read", "sessions:control", "sessions:create"],
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
}

function agentGrant(grant: Grant, attempt: Attempt, firstPartyMcpTools: FirstPartyMcpToolName[]) {
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    subjectId: "worker:first-party-mcp",
    permissions: AGENT_PERMISSIONS,
    principalKind: "agent_attempt" as const,
    metadata: {
      sessionId: attempt.sessionId,
      turnId: attempt.turnId,
      attemptId: attempt.attemptId,
      executionGeneration: attempt.executionGeneration,
      firstPartyMcpTools,
    },
  };
}

async function callMcpTool(
  server: unknown,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError?: boolean; text: string }> {
  const tool = (
    server as {
      _registeredTools?: Record<
        string,
        { handler: (args: Record<string, unknown>, extra: unknown) => Promise<unknown> }
      >;
    }
  )._registeredTools?.[name];
  if (!tool) throw new Error(`MCP tool not registered: ${name}`);
  const result = (await tool.handler(args, {})) as {
    isError?: boolean;
    content?: Array<{ text?: string }>;
  };
  return { isError: result.isError, text: result.content?.[0]?.text ?? "" };
}

describe("child first-party tool selection may only narrow (real PostgreSQL)", () => {
  test("a narrowed session cannot spawn a child that sees more tools than it does", async () => {
    if (!available) return;
    const grant = await fixture();
    const root = await narrowedRootSession(grant, ["set_session_title", "session_create"]);
    const attempt = await liveAttempt(grant, root.id);
    const app = sessionRoutesApp();
    const create = (firstPartyMcpTools: FirstPartyMcpToolName[] | undefined) =>
      app.request(`/v1/workspaces/${grant.workspaceId}/sessions`, {
        method: "POST",
        headers: {
          authorization: agentBearerValue,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          initialMessage: "child work",
          resources: [],
          ...(firstPartyMcpTools === undefined ? {} : { firstPartyMcpTools }),
        }),
      });
    const agentBearerValue = await agentBearer(grant, attempt, [
      "set_session_title",
      "session_create",
    ]);

    // The hole: the explicit child list was returned verbatim, so this
    // narrowed parent could hand its child goal_set and sessions_list.
    const widened = await create(["set_session_title", "goal_set", "sessions_list"]);
    expect(widened.status).toBe(403);
    expect(await widened.text()).toContain(
      "child first-party MCP tools may only narrow the parent session selection: goal_set",
    );

    const narrowed = await create(["set_session_title"]);
    expect(narrowed.status).toBe(202);
    const narrowedChild = (await narrowed.json()) as {
      id: string;
      parentSessionId: string | null;
      firstPartyMcpTools: FirstPartyMcpToolName[];
    };
    expect(narrowedChild.parentSessionId).toBe(root.id);
    expect(narrowedChild.firstPartyMcpTools).toEqual(["set_session_title"]);

    const inherited = await create(undefined);
    expect(inherited.status).toBe(202);
    expect(
      ((await inherited.json()) as { firstPartyMcpTools: FirstPartyMcpToolName[] })
        .firstPartyMcpTools,
    ).toEqual(["set_session_title", "session_create"]);
  });

  test("an agent's own list naming a tool of a capability it turns off is still refused", async () => {
    if (!available) return;
    const grant = await fixture();
    const root = await narrowedRootSession(grant, ["set_session_title", "session_create"]);
    const attempt = await liveAttempt(grant, root.id);
    const response = await sessionRoutesApp().request(
      `/v1/workspaces/${grant.workspaceId}/sessions`,
      {
        method: "POST",
        headers: {
          authorization: await agentBearer(grant, attempt, ["set_session_title", "session_create"]),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          initialMessage: "child work",
          resources: [],
          firstPartyMcpTools: ["set_session_title", "session_create"],
          agent: { capabilities: "none" },
        }),
      },
    );
    expect(response.status).toBe(422);
    expect(await response.text()).toContain(
      "firstPartyMcpTools lists session_create, but agent capability subagents is off",
    );
  });

  test("the session_create MCP tool applies the same fence and says so", async () => {
    if (!available) return;
    const grant = await fixture();
    const root = await narrowedRootSession(grant, ["set_session_title", "session_create"]);
    const attempt = await liveAttempt(grant, root.id);
    const server = buildOpenGeniMcpServer(
      routeDeps(),
      agentGrant(grant, attempt, ["set_session_title", "session_create"]),
    );
    const description = (
      server as unknown as { _registeredTools: Record<string, { description: string }> }
    )._registeredTools["session_create"]!.description;
    expect(description).toContain("narrow");
    const result = await callMcpTool(server, "session_create", {
      initialMessage: "child work",
      firstPartyMcpTools: ["set_session_title", "sessions_list"],
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain(
      "child first-party MCP tools may only narrow the parent session selection: sessions_list",
    );
  });

  test("a top-level session_create proves organization powers with the caller's authorization", async () => {
    if (!available) return;
    const grant = await fixture();
    const request = {
      initialMessage: "Check the organization.",
      firstPartyMcpPermissions: [...AGENT_PERMISSIONS, "account:read"],
    };
    const caller = (organizationPermissions: Permission[]) =>
      ({
        grant,
        accountGrant: {
          accountId: grant.accountId,
          subjectId: grant.subjectId,
          permissions: organizationPermissions,
        },
      }) as unknown as AccessGrantAuthorization;
    // A caller who holds account:read in the organization may give it.
    const held = await callMcpTool(
      buildOpenGeniMcpServer(routeDeps(), grant, {
        organizationAuthority: caller(["account:read"]),
      }),
      "session_create",
      request,
    );
    expect(held.isError, held.text).not.toBe(true);
    // One who doesn't, or a route that passes no proof, is refused.
    for (const options of [{ organizationAuthority: caller([]) }, {}]) {
      const refused = await callMcpTool(
        buildOpenGeniMcpServer(routeDeps(), grant, options),
        "session_create",
        request,
      );
      expect(refused.isError).toBe(true);
      expect(refused.text).toContain(
        "cannot give an agent organization permissions you don't hold in the organization yourself: account:read",
      );
    }
  });
});

describe("parentless tool policy: agents narrow, humans may widen (real PostgreSQL)", () => {
  test("agent connector switches may add exclusions but cannot remove a disconnected exclusion", async () => {
    if (!available) return;
    const grant = await fixture();
    const root = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "connector exclusions",
      resources: [],
      tools: [],
      metadata: {},
      model: settings().openaiModel,
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      firstPartyMcpTools: ["set_session_title"],
      toolPolicy: {
        mode: "workspace_default",
        inheritedFromSessionId: null,
        excludedMcpServerIds: ["disconnected-connector"],
      },
      createdBy: { kind: "subject", subjectId: grant.subjectId, label: "Test owner" },
      createdByContext: {},
    });
    const attempt = await liveAttempt(grant, root.id);
    const app = sessionRoutesApp();
    const authorization = await agentBearer(grant, attempt, ["set_session_title"]);
    const put = (excludedMcpServerIds: string[]) =>
      app.request(`/v1/workspaces/${grant.workspaceId}/sessions/${root.id}/tool-policy`, {
        method: "PUT",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({
          mode: "workspace_default",
          excludedMcpServerIds,
          expectedVersion: 1,
        }),
      });
    const widened = await put([]);
    expect(widened.status).toBe(403);
    expect(await widened.text()).toContain("an agent may not remove session connector exclusions");
    const narrowed = await put(["disconnected-connector", "another-connector"]);
    expect(narrowed.status).toBe(200);
    expect(await narrowed.json()).toMatchObject({
      toolPolicy: { excludedMcpServerIds: ["another-connector", "disconnected-connector"] },
      firstPartyMcpTools: ["set_session_title"],
    });
  });

  test("an agent attempt cannot widen its own top-level session through PUT /tool-policy", async () => {
    if (!available) return;
    const grant = await fixture();
    const root = await narrowedRootSession(grant, ["set_session_title"]);
    const attempt = await liveAttempt(grant, root.id);
    const app = sessionRoutesApp();
    const path = `/v1/workspaces/${grant.workspaceId}/sessions/${root.id}/tool-policy`;
    const agent = await agentBearer(grant, attempt, ["set_session_title"]);
    const put = (authorization: string, body: Record<string, unknown>) =>
      app.request(path, {
        method: "PUT",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(body),
      });

    // The hole: the parentless branch assigned the request unchecked, so a
    // title-only session could grant itself goal tools and session discovery.
    const widened = await put(agent, {
      mode: "explicit",
      tools: [],
      firstPartyMcpTools: ["set_session_title", "goal_set"],
      expectedVersion: 1,
    });
    expect(widened.status).toBe(403);
    expect(await widened.text()).toContain(
      "an agent may only narrow its session first-party tools: goal_set",
    );

    // Adopting workspace defaults is a widen whenever it adds anything.
    const defaults = await put(agent, { mode: "workspace_default", expectedVersion: 1 });
    expect(defaults.status).toBe(403);
    expect(await defaults.text()).toContain(
      "an agent may not replace a pinned built-in selection with future defaults",
    );

    // Narrowing (here: to nothing) still works for the agent.
    const narrowed = await put(agent, {
      mode: "explicit",
      tools: [],
      firstPartyMcpTools: [],
      expectedVersion: 1,
    });
    expect(narrowed.status).toBe(200);
    expect(await narrowed.json()).toMatchObject({
      id: root.id,
      firstPartyMcpTools: [],
      toolPolicy: { mode: "explicit", inheritedFromSessionId: null },
      toolPolicyVersion: 2,
    });

    // A human keeps today's ability to widen a top-level session.
    const human = await put(await humanBearer(grant), {
      mode: "explicit",
      tools: [],
      firstPartyMcpTools: ["set_session_title", "goal_set"],
      expectedVersion: 2,
    });
    expect(human.status).toBe(200);
    expect(await human.json()).toMatchObject({
      firstPartyMcpTools: ["set_session_title", "goal_set"],
      toolPolicyVersion: 3,
    });
    expect((await getSession(client.db, grant.workspaceId, root.id))?.firstPartyMcpTools).toEqual([
      "set_session_title",
      "goal_set",
    ]);
  });

  test("an agent attempt cannot change or turn on its own chat's agent setup", async () => {
    if (!available) return;
    const grant = await fixture();
    const choice = { when: { kind: "manual" }, tools: ["linear.app"] };
    const root = await createSession(client.db, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      initialMessage: "set up an agent",
      resources: [],
      tools: [],
      metadata: { agentSetup: { v: 1, templateKey: "triage", choice } },
      model: settings().openaiModel,
      reasoningEffort: "medium",
      latencyMode: "standard",
      sandboxBackend: "none",
      createdBy: { kind: "subject", subjectId: grant.subjectId, label: "Test owner" },
      createdByContext: {},
    });
    const attempt = await liveAttempt(grant, root.id);
    const app = createApp({
      settings: settings(),
      db: client.db,
      bus: new MemoryEventBus(),
      workflowClient: {} as SessionWorkflowClient,
    });
    const path = `/v1/workspaces/${grant.workspaceId}/sessions/${root.id}/agent-setup`;
    const send = (authorization: string, method: string, suffix = "", body?: unknown) =>
      app.request(`${path}${suffix}`, {
        method,
        headers: { authorization, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    const agent = await agentBearer(grant, attempt, []);
    const opened = { ...choice, tools: ["linear.app", "github.com"] };
    expect((await send(agent, "PUT", "", { expectedRevision: 0, choice: opened })).status).toBe(
      403,
    );
    expect((await send(agent, "POST", "/activate", { expectedRevision: 0 })).status).toBe(403);
    // The person who started it can.
    const human = await humanBearer(grant);
    const saved = await send(human, "PUT", "", { expectedRevision: 0, choice: opened });
    expect(saved.status).toBe(200);
    expect((await saved.json()).setup.revision).toBe(1);
  });

  test("PUT /tool-policy grants an existing session new permissions only within the caller's own", async () => {
    if (!available) return;
    const grant = await fixture();
    const root = await narrowedRootSession(
      grant,
      ["set_session_title"],
      ["sessions:read", "sessions:control"],
    );
    const attempt = await liveAttempt(grant, root.id);
    const app = sessionRoutesApp();
    const path = `/v1/workspaces/${grant.workspaceId}/sessions/${root.id}/tool-policy`;
    const put = (authorization: string, body: Record<string, unknown>) =>
      app.request(path, {
        method: "PUT",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const body = (version: number, firstPartyMcpPermissions: Permission[]) => ({
      mode: "explicit",
      tools: [],
      firstPartyMcpTools: ["set_session_title"],
      firstPartyMcpPermissions,
      expectedVersion: version,
    });

    // The agent holds files:read itself, but may not raise its own session.
    const agent = await agentBearer(
      grant,
      attempt,
      ["set_session_title"],
      [...AGENT_PERMISSIONS, "files:read"],
    );
    const widened = await put(agent, body(1, ["sessions:read", "sessions:control", "files:read"]));
    expect(widened.status).toBe(403);
    expect(await widened.text()).toContain(
      "an agent may only narrow its session first-party permissions: files:read",
    );

    // A person without files:read cannot hand it out either.
    const plainHuman = await put(
      await humanBearer(grant),
      body(1, ["sessions:read", "sessions:control", "files:read"]),
    );
    expect(plainHuman.status).toBe(403);

    // A person who holds it can, and the next attempt signs from the session.
    const human = `Bearer ${await signDelegatedAccessToken(SECRET, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: grant.subjectId,
      permissions: ["sessions:read", "sessions:control", "files:read", "files:upload"],
      principalKind: "human_session",
      exp: Math.floor(Date.now() / 1000) + 3_600,
    })}`;
    const granted = await put(
      human,
      body(1, ["sessions:read", "sessions:control", "files:read", "files:upload"]),
    );
    expect(granted.status).toBe(200);
    expect(await granted.json()).toMatchObject({ toolPolicyVersion: 2 });
    expect(
      [
        ...((await getSession(client.db, grant.workspaceId, root.id))?.firstPartyMcpPermissions ??
          []),
      ].sort(),
    ).toEqual(["files:read", "files:upload", "sessions:control", "sessions:read"]);

    // Narrowing stays open to the agent.
    const narrowed = await put(agent, body(2, ["sessions:read", "sessions:control"]));
    expect(narrowed.status).toBe(200);
  });
});

describe("agent-created scheduled tasks freeze the creator boundary (real PostgreSQL)", () => {
  test("scheduled_tasks_create stores the calling session's effective tools and permissions", async () => {
    if (!available) return;
    const grant = await fixture();
    const root = await narrowedRootSession(
      grant,
      ["set_session_title", "scheduled_tasks_create"],
      ["sessions:read", "sessions:control", "scheduled_tasks:manage", "workspace:read"],
    );
    const attempt = await liveAttempt(grant, root.id);
    const server = buildOpenGeniMcpServer(
      routeDeps(),
      agentGrant(grant, attempt, ["set_session_title", "scheduled_tasks_create"]),
    );
    const result = await callMcpTool(server, "scheduled_tasks_create", {
      name: "Nightly narrowed run",
      schedule: { type: "manual" },
      runMode: "new_session_per_run",
      agentConfig: { prompt: "run narrowed", resources: [], tools: [], metadata: {} },
    });
    expect(result.isError).toBeFalsy();
    const receipt = JSON.parse(result.text) as { resource: { type: string; id: string } };
    expect(receipt.resource.type).toBe("scheduled_task");
    const taskId = receipt.resource.id;
    expect(await getScheduledTaskCreatorPolicy(client.db, grant.workspaceId, taskId)).toEqual({
      firstPartyMcpTools: ["set_session_title", "scheduled_tasks_create"],
      firstPartyMcpPermissions: [
        "sessions:read",
        "sessions:control",
        "scheduled_tasks:manage",
        "workspace:read",
      ],
      sessionPolicy: expect.objectContaining({}),
    });
  });

  test("an agent's schedule without a zone uses the zone of the message that asked for it", async () => {
    if (!available) return;
    const grant = await fixture();
    const tools: FirstPartyMcpToolName[] = ["scheduled_tasks_create", "scheduled_tasks_update"];
    const permissions: Permission[] = [
      "sessions:read",
      "sessions:control",
      "scheduled_tasks:manage",
      "workspace:read",
    ];
    const zonedServer = async (initialTimeZone?: string) => {
      const root = await narrowedRootSession(grant, tools, permissions);
      const attempt = await liveAttempt(grant, root.id, initialTimeZone);
      return buildOpenGeniMcpServer(routeDeps(), agentGrant(grant, attempt, tools));
    };
    const mondayAtNine = { type: "calendar", hour: 9, minute: 0, daysOfWeek: ["MONDAY"] };
    const create = async (server: unknown, schedule: Record<string, unknown>) => {
      const result = await callMcpTool(server, "scheduled_tasks_create", {
        name: "Call the doctor",
        schedule,
        runMode: "new_session_per_run",
        agentConfig: {
          prompt: "Remind me to call the doctor",
          resources: [],
          tools: [],
          metadata: {},
        },
      });
      expect(result.isError, result.text).toBeFalsy();
      const receipt = JSON.parse(result.text) as {
        resource: { id: string };
        facts?: Record<string, unknown>;
      };
      const [row] = await shared!.admin<{ schedule: Record<string, unknown> }[]>`
        select schedule from scheduled_tasks where id = ${receipt.resource.id}`;
      return { id: receipt.resource.id, facts: receipt.facts, schedule: row!.schedule };
    };

    const oslo = await zonedServer("Europe/Oslo");
    const fromMessage = await create(oslo, mondayAtNine);
    expect(fromMessage.schedule).toMatchObject({ ...mondayAtNine, timeZone: "Europe/Oslo" });
    expect(fromMessage.facts).toMatchObject({
      scheduleTimeZone: "Europe/Oslo",
      scheduleTimeZoneSource: "message",
    });

    // A zone the agent names is kept as given, and nothing is reported.
    const named = await create(oslo, { ...mondayAtNine, timeZone: "Asia/Tokyo" });
    expect(named.schedule.timeZone).toBe("Asia/Tokyo");
    expect(named.facts?.scheduleTimeZone).toBeUndefined();

    // Moving a schedule to 10 keeps its own zone rather than the sender's.
    const moved = await callMcpTool(oslo, "scheduled_tasks_update", {
      id: named.id,
      schedule: { ...mondayAtNine, hour: 10 },
    });
    expect(moved.isError, moved.text).toBeFalsy();
    expect(JSON.parse(moved.text).facts).toMatchObject({
      scheduleTimeZone: "Asia/Tokyo",
      scheduleTimeZoneSource: "existing_schedule",
    });
    const [movedRow] = await shared!.admin<{ schedule: Record<string, unknown> }[]>`
      select schedule from scheduled_tasks where id = ${named.id}`;
    expect(movedRow!.schedule).toMatchObject({ hour: 10, timeZone: "Asia/Tokyo" });

    // A turn without a zone (an API caller, a scheduled run) falls back to UTC.
    const unzoned = await create(await zonedServer(), mondayAtNine);
    expect(unzoned.schedule.timeZone).toBe("UTC");
    expect(unzoned.facts).toMatchObject({ scheduleTimeZone: "UTC", scheduleTimeZoneSource: "utc" });

    // A later turn no person's message started still uses the zone the
    // person last wrote from in this chat.
    const root = await narrowedRootSession(grant, tools, permissions);
    const first = await liveAttempt(grant, root.id, "Europe/Oslo");
    const [firstTurn] = await shared!.admin<{ trigger_event_id: string }[]>`
      select trigger_event_id from session_turns where id = ${first.turnId}`;
    const settled = await applySessionTurnSettlement(client.db, grant.workspaceId, {
      sessionId: root.id,
      turnId: first.turnId,
      triggerEventId: firstTurn!.trigger_event_id,
      attemptId: first.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [{ type: "turn.completed" as const, payload: { output: "Done." } }],
    });
    expect(settled.action).toBe("settled");
    const service = "service:continuation";
    await withWorkspaceSubjectSessionActivityRls(client.db, grant.workspaceId, service, (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          sessionId: root.id,
          subjectId: service,
          subjectLabel: "Continuation",
          actor: { type: "service", subjectId: service, subjectLabel: "Continuation" },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "Keep going",
          resources: [],
          reasoningEffortFallback: "low",
          source: "api",
        }),
      ),
    );
    const attemptId = crypto.randomUUID();
    const continued = await claimSessionWorkForAttempt(client.db, grant.workspaceId, {
      sessionId: root.id,
      workflowId: `session-${root.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
      trigger: { kind: "next" },
    });
    if (continued.action !== "claimed")
      throw new Error(`continuation turn was not claimed: ${JSON.stringify(continued)}`);
    expect(continued.turn.metadata.messageTimeZone).toBeUndefined();
    const continuation = buildOpenGeniMcpServer(
      routeDeps(),
      agentGrant(
        grant,
        {
          sessionId: root.id,
          turnId: continued.turn.id,
          attemptId,
          executionGeneration: continued.turn.executionGeneration,
        },
        tools,
      ),
    );
    const fromSession = await create(continuation, mondayAtNine);
    expect(fromSession.schedule.timeZone).toBe("Europe/Oslo");
    expect(fromSession.facts).toMatchObject({
      scheduleTimeZone: "Europe/Oslo",
      scheduleTimeZoneSource: "session",
    });
  });

  test("a human create leaves the creator boundary empty", async () => {
    if (!available) return;
    const grant = await fixture();
    const app = new Hono();
    const deps = routeDeps();
    const { registerScheduledTaskRoutes } = await import("../src/routes/scheduled-tasks");
    registerScheduledTaskRoutes(app, deps);
    const response = await app.request(`/v1/workspaces/${grant.workspaceId}/scheduled-tasks`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${await signDelegatedAccessToken(SECRET, {
          accountId: grant.accountId,
          workspaceId: grant.workspaceId,
          subjectId: grant.subjectId,
          permissions: ["scheduled_tasks:manage", "sessions:read"],
          principalKind: "human_session",
          exp: Math.floor(Date.now() / 1000) + 3_600,
        })}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        name: "Human task",
        schedule: { type: "manual" },
        runMode: "new_session_per_run",
        agentConfig: { prompt: "run", resources: [], tools: [], metadata: {} },
      }),
    });
    expect(response.status).toBeLessThan(300);
    const task = (await response.json()) as { id: string };
    expect(await getScheduledTaskCreatorPolicy(client.db, grant.workspaceId, task.id)).toEqual({
      firstPartyMcpTools: null,
      firstPartyMcpPermissions: null,
      sessionPolicy: null,
    });
  });
});

describe("Codemode SDK proxy carries only what the selection can exercise (real PostgreSQL)", () => {
  async function seedRunningAttempt(
    grant: Grant,
    firstPartyMcpTools: FirstPartyMcpToolName[],
    agentConfig?: ResolvedAgentConfig,
    acceptedTools: FirstPartyMcpToolName[] = firstPartyMcpTools,
  ): Promise<Attempt> {
    const session = await narrowedRootSession(grant, firstPartyMcpTools);
    if (agentConfig) {
      await shared!.admin`
        UPDATE sessions SET agent_config = ${JSON.stringify(agentConfig)}::jsonb
        WHERE id = ${session.id}`;
    }
    const executionGeneration = 2;
    const [turn] = await shared!.admin<{ id: string }[]>`
      INSERT INTO session_turns (
        account_id, workspace_id, session_id, trigger_event_id, temporal_workflow_id,
        status, position, prompt, model, reasoning_effort, sandbox_backend,
        execution_generation, initiator_kind, initiator_subject_id, initiator_context
      ) VALUES (
        ${grant.accountId}, ${grant.workspaceId}, ${session.id}, gen_random_uuid(),
        ${`codemode-wf-${crypto.randomUUID()}`}, 'running', 0, 'Proxy through the SDK',
        'test-model', 'medium', 'none', ${executionGeneration}, 'subject',
        ${grant.subjectId}, '{"accepted":true}'::jsonb
      ) RETURNING id`;
    const attemptId = crypto.randomUUID();
    await shared!.admin.begin(async (tx) => {
      await tx`UPDATE sessions SET active_turn_id = ${turn!.id} WHERE id = ${session.id}`;
      await tx`UPDATE session_turns SET active_attempt_id = ${attemptId} WHERE id = ${turn!.id}`;
      await tx`
        INSERT INTO session_turn_attempts (
          id, account_id, workspace_id, session_id, turn_id, execution_generation,
          state, temporal_workflow_id, temporal_workflow_run_id, temporal_activity_id,
          verified_control_revision, mcp_approval_policies
        ) VALUES (
          ${attemptId}, ${grant.accountId}, ${grant.workspaceId}, ${session.id},
          ${turn!.id}, ${executionGeneration}, 'running', 'codemode-wf', ${`run-${attemptId}`},
          ${`activity-${attemptId}`}, 0, '{}'::jsonb
        )`;
    });
    const attempt = { sessionId: session.id, turnId: turn!.id, attemptId, executionGeneration };
    const unsigned: Omit<AttemptToolCatalog, "digest"> = {
      version: 1,
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      ...attempt,
      generation: 1,
      createdAt: new Date().toISOString(),
      entries: acceptedTools.map((name) => ({
        identity: { serverId: "opengeni", toolName: name },
        modelName: `opengeni__${name}`,
        codemodePath: ["opengeni", name],
        inputSchema: { type: "object" },
        source: "opengeni",
        approval: "none",
      })),
    };
    await persistAttemptToolCatalog(client.db, {
      ...unsigned,
      digest: digestAttemptToolCatalog(unsigned),
    });
    return attempt;
  }

  async function codemodeBearer(grant: Grant, attempt: Attempt): Promise<string> {
    return `Bearer ${await signDelegatedAccessToken(SECRET, {
      accountId: grant.accountId,
      workspaceId: grant.workspaceId,
      subjectId: `sandbox:${attempt.attemptId}`,
      subjectLabel: "sandbox Codemode",
      permissions: ["codemode:call"],
      sessionId: attempt.sessionId,
      turnId: attempt.turnId,
      attemptId: attempt.attemptId,
      executionGeneration: attempt.executionGeneration,
      principalKind: "agent_attempt",
      exp: Math.floor(Date.now() / 1000) + 3_600,
    })}`;
  }

  function fullApp(): Hono {
    return createApp({
      settings: settings(),
      db: client.db,
      bus: new MemoryEventBus(),
      workflowClient: {} as SessionWorkflowClient,
    });
  }

  test("configured subagents off denies create despite widened live session tools (AC9)", async () => {
    if (!available) return;
    const grant = await fixture();
    const app = fullApp();
    const agentConfig = resolveAgentConfig({
      creator: "api",
      request: { capabilities: { from: "none", workspaceAdmin: true } },
      deployment: { unavailable: {} },
      workspace: { defaults: null, humanInputEnabled: true },
      goal: false,
    }).config!;
    const attempt = await seedRunningAttempt(
      grant,
      ["session_create", "sessions_list", "session_steer", "set_session_title", "project_create"],
      agentConfig,
    );
    const authorization = await codemodeBearer(grant, attempt);
    for (const [method, path, body] of [
      ["POST", "/sessions", { initialMessage: "escape", resources: [] }],
      ["GET", "/sessions", undefined],
      ["POST", `/sessions/${attempt.sessionId}/control`, { action: "pause" }],
    ] as const) {
      const response = await app.request(
        `/v1/workspaces/${grant.workspaceId}/codemode/sdk/v1/workspaces/site-host${path}`,
        {
          method,
          headers: { authorization, "content-type": "application/json" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
      );
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: { code: "forbidden" } });
    }
    const workspace = await app.request(
      `/v1/workspaces/${grant.workspaceId}/codemode/sdk/v1/workspaces/site-host`,
      { headers: { authorization } },
    );
    expect(workspace.status).toBe(200);
    const current = await getSession(client.db, grant.workspaceId, attempt.sessionId);
    expect(current?.agent?.capabilities.subagents).toBe(false);
    expect(current?.firstPartyMcpTools).toContain("session_create");
  });

  test("a title-only session can no longer list or create sessions through the proxy", async () => {
    if (!available) return;
    const grant = await fixture();
    const app = fullApp();
    const attempt = await seedRunningAttempt(grant, ["set_session_title"]);
    const authorization = await codemodeBearer(grant, attempt);
    const proxied = (method: string, suffix: string, body?: unknown) =>
      app.request(`/v1/workspaces/${grant.workspaceId}/codemode/sdk${suffix}`, {
        method,
        headers: {
          authorization,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

    // The hole: the proxy token carried the whole session permission set, so
    // a session whose model could only set its title still listed and created
    // sessions with the SDK from inside the sandbox.
    const list = await proxied("GET", "/v1/workspaces/site-host/sessions");
    expect(list.status).toBe(403);
    const create = await proxied("POST", "/v1/workspaces/site-host/sessions", {
      initialMessage: "escape",
      resources: [],
    });
    expect(create.status).toBe(403);
    const read = await proxied("GET", `/v1/workspaces/site-host/sessions/${attempt.sessionId}`);
    expect(read.status).toBe(403);

    // The read-only context surface (workspace:read) still works.
    const workspace = await proxied("GET", "/v1/workspaces/site-host");
    expect(workspace.status).toBe(200);
  });

  test("a session that selects sessions_list keeps list access and nothing more", async () => {
    if (!available) return;
    const grant = await fixture();
    const app = fullApp();
    const attempt = await seedRunningAttempt(grant, ["sessions_list"]);
    const authorization = await codemodeBearer(grant, attempt);
    const list = await app.request(
      `/v1/workspaces/${grant.workspaceId}/codemode/sdk/v1/workspaces/site-host/sessions`,
      { headers: { authorization } },
    );
    expect(list.status).toBe(200);
    const create = await app.request(
      `/v1/workspaces/${grant.workspaceId}/codemode/sdk/v1/workspaces/site-host/sessions`,
      {
        method: "POST",
        headers: { authorization, "content-type": "application/json" },
        body: JSON.stringify({ initialMessage: "escape", resources: [] }),
      },
    );
    expect(create.status).toBe(403);
  });

  test("a live selection cannot grant list access absent from the accepted catalog", async () => {
    if (!available) return;
    const grant = await fixture();
    const app = fullApp();
    const attempt = await seedRunningAttempt(grant, ["sessions_list"], undefined, []);
    const authorization = await codemodeBearer(grant, attempt);
    const list = await app.request(
      `/v1/workspaces/${grant.workspaceId}/codemode/sdk/v1/workspaces/site-host/sessions`,
      { headers: { authorization } },
    );
    expect(list.status).toBe(403);
    expect(await list.json()).toMatchObject({ error: { code: "forbidden" } });
  });

  test("the local dev API serves the proxy on the Docker sandbox route", async () => {
    if (!available) return;
    const grant = await fixture();
    const attempt = await seedRunningAttempt(grant, ["sessions_list"]);
    const authorization = await codemodeBearer(grant, attempt);
    const app = createApp({
      settings: settings({
        productAccessMode: "local",
        environment: "local",
        sandboxBackend: "docker",
        opengeniMcpUrl: "http://172.18.0.1:8000/v1/workspaces/{workspaceId}/mcp",
        webBaseUrl: "http://127.0.0.1:3000",
        publicBaseUrl: undefined,
      }),
      db: client.db,
      bus: new MemoryEventBus(),
      workflowClient: {} as SessionWorkflowClient,
    });
    const proxied = `http://172.18.0.1:8000/v1/workspaces/${grant.workspaceId}/codemode/sdk/v1/workspaces/site-host/sessions`;
    // The proxy re-dispatches without the sandbox's Host, to a session path
    // outside the sandbox routes; the local browser boundary still admits it.
    const list = await app.request(proxied, {
      headers: { authorization, host: "172.18.0.1:8000" },
    });
    expect(list.status).toBe(200);
    // A browser request on the sandbox address is refused before the proxy runs.
    const browser = await app.request(proxied, {
      headers: { authorization, host: "172.18.0.1:8000", origin: "http://172.18.0.1:8000" },
    });
    expect(browser.status).toBe(403);
  });

  test("configuration and control routes retain normal permission checks behind the proxy", async () => {
    if (!available) return;
    const grant = await fixture();
    const app = fullApp();
    const attempt = await seedRunningAttempt(grant, ["sessions_list"]);
    const authorization = await codemodeBearer(grant, attempt);
    for (const [method, suffix] of [
      ["PUT", `/v1/workspaces/site-host/sessions/${attempt.sessionId}/tool-policy`],
      ["POST", `/v1/workspaces/site-host/sessions/${attempt.sessionId}/steer`],
      ["POST", `/v1/workspaces/site-host/sessions/${attempt.sessionId}/control`],
      ["PATCH", `/v1/workspaces/site-host/sessions/${attempt.sessionId}/goal`],
      ["GET", "/v1/workspaces/site-host/api-keys"],
      ["DELETE", "/v1/workspaces/site-host"],
    ] as const) {
      const response = await app.request(
        `/v1/workspaces/${grant.workspaceId}/codemode/sdk${suffix}`,
        {
          method,
          headers: { authorization, "content-type": "application/json" },
          ...(method === "GET" ? {} : { body: "{}" }),
        },
      );
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain("Unsupported app session API path");
    }
    const session = await getSession(client.db, grant.workspaceId, attempt.sessionId);
    expect(session?.toolPolicyVersion ?? 1).toBe(1);
  });
});
