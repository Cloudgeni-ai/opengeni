import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  FIRST_PARTY_MCP_TOOL_NAMES,
  resolveAgentToolFamilies,
  signDelegatedAccessToken,
  type AccessGrant,
  type AgentConfigRequest,
  type FirstPartyMcpToolName,
  type Permission,
  type Session,
  type SessionAuthorizationListScope,
} from "@opengeni/contracts";
import {
  addSessionSystemUpdate,
  appendSessionEvents,
  applySessionTurnSettlement,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createOrganizationApiKey,
  createSessionGoal,
  ensureExternalIdentity,
  getSession,
  getSessionGoal,
  grantSessionAdminAccess,
  persistAttemptToolCatalog,
  setOrganizationAgentAdminAccess,
  upsertWorkClaim,
  type DbClient,
} from "@opengeni/db";
import type { ApiRouteDeps, SessionWorkflowClient } from "@opengeni/core";
import { createAttemptToolEnvironment } from "@opengeni/codemode";
import { resolveSessionFirstPartyMcpTools } from "@opengeni/config";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import type { Hono } from "hono";
import { assertConfiguredCodemodeSessionProxyPath, createApp } from "../src/app";
import { buildOpenGeniMcpServer } from "../src/mcp/server";
import { createScheduledTaskActivities } from "../../worker/src/activities/scheduled-tasks";
import type { ActivityServices } from "../../worker/src/activities/types";

// ---------------------------------------------------------------------------
// `agent.readChats`: an agent whose session reaches only its own tree may also
// find and read, as conversation text, the chats of the person its turn acts
// for. Real HTTP creates, real claimed turns, real signed claims, and the same
// MCP handlers and routes a live agent uses.
// ---------------------------------------------------------------------------

const SECRET = "session-read-chats-secret";
const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
const PERSON_PERMISSIONS: Permission[] = [
  "workspace:read",
  "sessions:create",
  "sessions:read",
  "sessions:control",
];
const READER: AgentConfigRequest = {
  capabilities: { from: "all", subagents: false },
  readChats: true,
};
const PLAIN: AgentConfigRequest = { capabilities: { from: "all", subagents: false } };
const CONVERSATION_ONLY = /may only list and search chats and read their conversation text/u;

let available = true;
let shared: SharedTestDatabase | null = null;
let client: DbClient;

setDefaultTimeout(180_000);

type Fixture = {
  accountId: string;
  workspaceId: string;
  person: string;
  colleague: string;
  app: Hono;
  deps: ApiRouteDeps;
};
type Attempt = {
  sessionId: string;
  turnId: string;
  triggerEventId: string;
  attemptId: string;
  executionGeneration: number;
};

function dependencies(): ApiRouteDeps {
  const noop = async () => undefined;
  return {
    settings: testSettings({
      productAccessMode: "managed",
      delegationSecret: SECRET,
      sandboxBackend: "none",
      allowedFirstPartyMcpTools: [...FIRST_PARTY_MCP_TOOL_NAMES],
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: new Proxy({}, { get: () => noop }) as unknown as SessionWorkflowClient,
    objectStorage: {} as never,
    githubStateSecret: "session-read-chats-state",
    documentIndexer: { indexDocument: noop },
    getDocumentServices: () => ({ embedder: undefined }) as never,
    resumeBoxById: async () => {
      throw new Error("sandbox resume is not used with backend=none");
    },
  } as unknown as ApiRouteDeps;
}

async function fixture(): Promise<Fixture> {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "session-read-chats",
    accountExternalId: `account-${suffix}`,
    accountName: "Read chats",
    workspaceExternalSource: "session-read-chats",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Read chats",
    subjectId: `user:person-${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const deps = dependencies();
  const colleague = `user:colleague-${suffix}`;
  // A private chat belongs to an active organization membership; row security
  // shows it to nobody, its owner included, without one.
  await shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    for (const subjectId of [grant.subjectId, colleague]) {
      const personal = crypto.randomUUID();
      await tx`insert into workspaces (id, account_id, name, settings)
        values (${personal}, ${grant.accountId}, 'Personal', '{}')`;
      await tx`insert into workspace_inference_controls (workspace_id, account_id)
        values (${personal}, ${grant.accountId})`;
      await tx`delete from organization_memberships
        where account_id = ${grant.accountId} and subject_id = ${subjectId}`;
      await tx`insert into organization_memberships
        (id, account_id, subject_id, role, status, personal_workspace_id)
        values (${crypto.randomUUID()}, ${grant.accountId}, ${subjectId}, 'member', 'active', ${personal})`;
      await tx`insert into workspace_memberships (account_id, workspace_id, subject_id, role, permissions)
        values (${grant.accountId}, ${grant.workspaceId}, ${subjectId}, 'member',
          ${tx.json(PERSON_PERMISSIONS)}) on conflict do nothing`;
    }
  });
  return {
    accountId: grant.accountId,
    workspaceId: grant.workspaceId,
    person: grant.subjectId,
    colleague,
    app: createApp(deps),
    deps,
  };
}

async function personBearer(
  f: Fixture,
  subjectId: string,
  permissions: Permission[] = PERSON_PERMISSIONS,
): Promise<string> {
  return `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId,
    permissions,
    principalKind: "human_session",
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
}

async function request(
  f: Fixture,
  bearer: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; json: any }> {
  const response = await f.app.request(`/v1/workspaces/${f.workspaceId}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: bearer },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json: unknown = text;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: response.status, json };
}

async function createChat(
  f: Fixture,
  subjectId: string,
  message: string,
  body: Record<string, unknown> = {},
  permissions?: Permission[],
): Promise<Session> {
  const created = await request(
    f,
    await personBearer(f, subjectId, permissions),
    "POST",
    "/sessions",
    { initialMessage: message, model: "scripted-model", ...body },
  );
  expect(created.status, JSON.stringify(created.json)).toBe(202);
  return created.json as Session;
}

async function liveAttempt(f: Fixture, sessionId: string): Promise<Attempt> {
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(client.db, f.workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: crypto.randomUUID(),
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error(`turn was not claimed: ${claimed.reason}`);
  return {
    sessionId,
    turnId: claimed.turn.id,
    triggerEventId: claimed.turn.triggerEventId,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
}

/** The claims the worker signs for an attempt. */
const claimsOf = ({ triggerEventId: _event, ...claims }: Attempt) => claims;

async function completeTurn(f: Fixture, attempt: Attempt): Promise<void> {
  await applySessionTurnSettlement(client.db, f.workspaceId, {
    sessionId: attempt.sessionId,
    turnId: attempt.turnId,
    triggerEventId: attempt.triggerEventId,
    attemptId: attempt.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [],
  });
}

/** The turn the platform starts by itself to continue a goal, caused by `after`. */
async function goalContinuation(f: Fixture, after: Attempt): Promise<Attempt> {
  const scope = { accountId: f.accountId, workspaceId: f.workspaceId, sessionId: after.sessionId };
  const goal =
    (await getSessionGoal(client.db, f.workspaceId, after.sessionId)) ??
    (await createSessionGoal(client.db, { ...scope, text: "Find out", createdBy: "api" }));
  const update = await addSessionSystemUpdate(client.db, {
    ...scope,
    kind: "goal_continuation",
    classification: "info",
    sourceId: goal.id,
    dedupeKey: crypto.randomUUID(),
    summary: "Continue",
    payload: {
      type: "goal_continuation",
      goalId: goal.id,
      goalVersion: goal.version,
      autoContinuation: 1,
      prompt: "Continue",
    },
    lineage: { causalTurnId: after.turnId, goalId: goal.id },
  });
  if (!update.added) throw new Error(`goal continuation refused: ${update.reason}`);
  return await liveAttempt(f, after.sessionId);
}

/** Saves a schedule over HTTP and lets the worker start one run of it. */
async function scheduledRun(
  f: Fixture,
  headers: Record<string, string>,
  body: Record<string, unknown>,
): Promise<Session> {
  const saved = await f.app.request(`/v1/workspaces/${f.workspaceId}/scheduled-tasks`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({
      name: `Schedule ${crypto.randomUUID()}`,
      schedule: { type: "interval", everySeconds: 3_600 },
      runMode: "new_session_per_run",
      ...body,
    }),
  });
  const task = (await saved.json()) as { id: string };
  expect(saved.status, JSON.stringify(task)).toBe(201);
  const noop = async () => undefined;
  const run = await createScheduledTaskActivities(
    async () =>
      ({
        settings: f.deps.settings,
        db: client.db,
        bus: f.deps.bus,
        wakeSessionWorkflow: noop,
      }) as unknown as ActivityServices,
  ).dispatchScheduledTaskRun({
    workspaceId: f.workspaceId,
    taskId: task.id,
    triggerType: "scheduled",
    producerKey: crypto.randomUUID(),
  });
  if (run.action !== "start" && run.action !== "signal") throw new Error(JSON.stringify(run));
  return (await getSession(client.db, f.workspaceId, run.sessionId))!;
}

/** A chat with a claimed prompt, an answer and a tool call that must never leak. */
async function chatWithHistory(
  f: Fixture,
  subjectId: string,
  topic: string,
  body: Record<string, unknown> = {},
): Promise<Session> {
  const session = await createChat(f, subjectId, `question about ${topic}`, body);
  const attempt = await liveAttempt(f, session.id);
  await appendSessionEvents(client.db, f.workspaceId, session.id, [
    {
      type: "agent.toolCall.created",
      turnId: attempt.turnId,
      payload: { id: "call_1", name: "exec_command", arguments: { cmd: `cat ${topic}-secret` } },
    },
    {
      type: "agent.toolCall.output",
      turnId: attempt.turnId,
      payload: { id: "call_1", output: `tool output ${topic}-secret` },
    },
    {
      type: "agent.message.completed",
      turnId: attempt.turnId,
      payload: { text: `answer about ${topic}` },
    },
  ]);
  return session;
}

/** Tenancy changes a person makes elsewhere; the row is all the agent path reads. */
async function setPrivate(sessionId: string, ownerSubjectId: string): Promise<void> {
  await shared!.admin.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set visibility = 'user_private', owner_subject_id = ${ownerSubjectId},
      owner_organization_membership_id = (select id from organization_memberships
        where account_id = sessions.account_id and subject_id = ${ownerSubjectId})
      where id = ${sessionId}`;
  });
}

async function setSlackPrivate(f: Fixture, sessionId: string, owner: string): Promise<void> {
  const [connection] = await shared!.admin<Array<{ id: string }>>`
    insert into connections (account_id, workspace_id, provider_domain, kind, status, credential_encrypted)
    values (${f.accountId}, ${f.workspaceId}, 'slack.com', 'app_install', 'active', 'sealed') returning id`;
  await shared!.admin`
    insert into slack_interactions (
      account_id, workspace_id, connection_id, slack_team_id, slack_channel_id, slack_thread_ts,
      route_key, triggering_provider_event_id, owning_subject_id, visibility,
      session_reservation_id, session_id
    ) values (
      ${f.accountId}, ${f.workspaceId}, ${connection!.id}, ${`T-${sessionId}`}, 'D1', '1.1',
      ${`route-${sessionId}`}, ${`event-${sessionId}`}, ${owner}, 'private', ${sessionId}, ${sessionId}
    )`;
}

const AGENT_PERMISSIONS: Permission[] = [
  "workspace:read",
  "sessions:create",
  "sessions:read",
  "sessions:control",
  "goals:manage",
  "scheduled_tasks:manage",
  "codemode:call",
];

/** The tools the worker would sign for this session's turn. */
function signedTools(f: Fixture, session: Session): FirstPartyMcpToolName[] {
  return resolveAgentToolFamilies(session.agent, { sandboxAttached: false }).firstPartyTools(
    resolveSessionFirstPartyMcpTools(f.deps.settings, session, {}),
  );
}

function agentGrant(
  f: Fixture,
  attempt: Attempt,
  tools: readonly FirstPartyMcpToolName[],
): AccessGrant {
  return {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: `worker:${attempt.sessionId}`,
    permissions: AGENT_PERMISSIONS,
    principalKind: "agent_attempt",
    metadata: { ...claimsOf(attempt), firstPartyMcpTools: [...tools] },
  };
}

async function agentBearer(
  f: Fixture,
  attempt: Attempt,
  tools: readonly FirstPartyMcpToolName[],
): Promise<string> {
  return `Bearer ${await signDelegatedAccessToken(SECRET, {
    accountId: f.accountId,
    workspaceId: f.workspaceId,
    subjectId: `worker:${attempt.sessionId}`,
    permissions: AGENT_PERMISSIONS,
    principalKind: "agent_attempt",
    ...claimsOf(attempt),
    firstPartyMcpTools: [...tools],
    exp: Math.floor(Date.now() / 1000) + 3_600,
  })}`;
}

type ToolServer = ReturnType<typeof buildOpenGeniMcpServer>;

function toolNames(server: ToolServer): string[] {
  return Object.keys((server as unknown as { _registeredTools: object })._registeredTools).filter(
    (name) => !name.startsWith("__opengeni_empty_"),
  );
}

async function call(server: ToolServer, name: string, args: Record<string, unknown>): Promise<any> {
  const tool = (
    server as unknown as {
      _registeredTools: Record<
        string,
        { handler: (args: unknown, extra: unknown) => Promise<any> }
      >;
    }
  )._registeredTools[name];
  if (!tool) throw new Error(`MCP tool not registered: ${name}`);
  const result = await tool.handler(args, {});
  const text = result.content?.[0]?.text as string;
  if (result.isError) throw new Error(text);
  return JSON.parse(text);
}

async function listed(server: ToolServer, args: Record<string, unknown> = {}): Promise<string[]> {
  const page = await call(server, "sessions_list", { limit: 100, ...args });
  return (page.sessions as Array<{ id: string }>).map((row) => row.id).sort();
}

const ids = (...sessions: Session[]) => sessions.map((session) => session.id).sort();
const DENIED = /Session not found or access denied/u;

async function reader(
  f: Fixture,
  options: {
    agent?: AgentConfigRequest;
    agentAccess?: "session" | "user" | "workspace";
    permissions?: Permission[];
  } = {},
) {
  const session = await createChat(
    f,
    f.person,
    "What did we decide last week?",
    { agentAccess: options.agentAccess ?? "session", agent: options.agent ?? READER },
    options.permissions,
  );
  const attempt = await liveAttempt(f, session.id);
  const tools = signedTools(f, session);
  return {
    session,
    attempt,
    tools,
    server: buildOpenGeniMcpServer(f.deps, agentGrant(f, attempt, tools)),
    /** The same attempt holding every tool name, to prove the server refuses, not the list. */
    everyTool: buildOpenGeniMcpServer(
      f.deps,
      agentGrant(f, attempt, [...FIRST_PARTY_MCP_TOOL_NAMES]),
    ),
    bearer: await agentBearer(f, attempt, tools),
  };
}

/** An app that embeds Opengeni with an organization key and acts as its own users. */
async function embeddingApp(f: Fixture) {
  const token = crypto.randomUUID();
  const manage: Permission[] = [
    ...PERSON_PERMISSIONS,
    "scheduled_tasks:manage",
    "scheduled_tasks:run",
  ];
  await createOrganizationApiKey(client.db, {
    accountId: f.accountId,
    name: "Host",
    prefix: "test",
    keyHash: createHash("sha256").update(token).digest("hex"),
    permissions: [...manage, "workspace:admin", "members:manage", "account:admin"],
  });
  const service = { authorization: `Bearer ${token}`, "content-type": "application/json" };
  const post = async (headers: Record<string, string>, path: string, body: unknown) => {
    const response = await f.app.request(`/v1/workspaces/${f.workspaceId}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.status, text).toBeLessThan(300);
    return JSON.parse(text);
  };
  return {
    person: async () => {
      const identity = { source: "example:instance", externalId: crypto.randomUUID() };
      const { subjectId } = await ensureExternalIdentity(client.db, {
        accountId: f.accountId,
        ...identity,
      });
      await post(service, "/external-members", {
        identity,
        permissions: manage,
        operationId: crypto.randomUUID(),
      });
      const headers = {
        ...service,
        "x-opengeni-external-actor": encodeURIComponent(
          JSON.stringify({ mode: "external", identity }),
        ),
      };
      return {
        subjectId,
        headers,
        post: async (path: string, body: unknown) => await post(headers, path, body),
        create: async (agent: AgentConfigRequest): Promise<Session> =>
          await post(headers, "/sessions", {
            initialMessage: "What did we decide?",
            model: "scripted-model",
            agentAccess: "session",
            agent,
          }),
      };
    },
  };
}

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("api-session-read-chats");
  if (!shared) {
    if (requireRealDatabase) {
      throw new Error("PostgreSQL test database unavailable while OPENGENI_REQUIRE_REAL_DB=1");
    }
    available = false;
    console.warn("[api-session-read-chats] PostgreSQL unavailable, skipping");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

describe("agent.readChats (real PostgreSQL, HTTP + first-party MCP)", () => {
  test("reads exactly the chats its person can open", async () => {
    if (!available) return;
    const f = await fixture();
    const own = await chatWithHistory(f, f.person, "budget");
    const ownPrivate = await chatWithHistory(f, f.person, "salary");
    await setPrivate(ownPrivate.id, f.person);
    const ownSlack = await chatWithHistory(f, f.person, "standup");
    await setSlackPrivate(f, ownSlack.id, f.person);
    const colleagueShared = await chatWithHistory(f, f.colleague, "launch");
    const colleaguePrivate = await chatWithHistory(f, f.colleague, "resignation");
    await setPrivate(colleaguePrivate.id, f.colleague);
    const colleagueSlack = await chatWithHistory(f, f.colleague, "holiday");
    await setSlackPrivate(f, colleagueSlack.id, f.colleague);
    const elsewhere = await fixture();
    const foreign = await chatWithHistory(elsewhere, elsewhere.person, "foreign");
    const agent = await reader(f);

    const visible = [own, ownPrivate, ownSlack, colleagueShared];
    expect(await listed(agent.server)).toEqual(ids(agent.session, ...visible));
    // The list and every read agree with what the person's own requests show.
    const bearer = await personBearer(f, f.person);
    const native = await request(f, bearer, "GET", "/sessions?limit=100");
    expect((native.json as Session[]).map((row) => row.id).sort()).toEqual(
      ids(agent.session, ...visible),
    );
    for (const [chat, topic] of [
      [own, "budget"],
      [ownPrivate, "salary"],
      [ownSlack, "standup"],
      [colleagueShared, "launch"],
    ] as const) {
      const page = await call(agent.server, "session_events", { sessionId: chat.id });
      expect(page.view).toBe("conversation");
      expect(JSON.stringify(page)).toContain(`question about ${topic}`);
      expect(JSON.stringify(page)).toContain(`answer about ${topic}`);
      expect(JSON.stringify(page)).not.toContain("-secret");
      expect((await request(f, bearer, "GET", `/sessions/${chat.id}`)).status).toBe(200);
      const found = await call(agent.server, "session_events", {
        sessionId: chat.id,
        query: "about",
      });
      expect(found.matches).toHaveLength(2);
    }
    for (const chat of [colleaguePrivate, colleagueSlack, foreign]) {
      expect((await request(f, bearer, "GET", `/sessions/${chat.id}`)).status).toBe(404);
      for (const selection of [{}, { query: "about" }, { view: "tools" }, { view: "debug" }]) {
        await expect(
          call(agent.server, "session_events", { sessionId: chat.id, ...selection }),
        ).rejects.toThrow(DENIED);
      }
    }
    // Search (every chat here has the default title) and previews hold the same line.
    expect(await listed(agent.server, { query: "New conversation" })).toEqual(
      ids(agent.session, ...visible),
    );
    const preview = await call(agent.server, "sessions_list", { includeLastMessage: true });
    expect(JSON.stringify(preview)).toContain("answer about launch");
    expect(JSON.stringify(preview)).not.toContain("answer about resignation");
    expect(JSON.stringify(preview)).not.toContain("answer about holiday");
    expect(await listed(agent.server, { visibility: "private" })).toEqual(ids(ownPrivate));
    expect(await listed(agent.server, { mineOnly: true })).not.toContain(colleagueShared.id);
  });

  test("a chat the person loses is gone on the next call, also mid-page", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.colleague, "launch");
    const agent = await reader(f);
    const page = await call(agent.server, "session_events", { sessionId: chat.id, limit: 1 });
    expect(page.nextCursor).toBeString();
    await setPrivate(chat.id, f.colleague);
    await expect(call(agent.server, "session_events", { sessionId: chat.id })).rejects.toThrow(
      DENIED,
    );
    await expect(
      call(agent.server, "session_events", { sessionId: chat.id, cursor: page.nextCursor }),
    ).rejects.toThrow(DENIED);
    expect(await listed(agent.server)).toEqual(ids(agent.session));
    // Once the turn is over its credentials read nothing more.
    await shared!
      .admin`update session_turn_attempts set state = 'closed', outcome = 'completed', closed_at = now()
      where id = ${agent.attempt.attemptId}`;
    await expect(call(agent.server, "sessions_list", {})).rejects.toThrow(DENIED);
  });

  test("archived chats stay findable and readable, and say so", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.person, "budget");
    const agent = await reader(f);
    const bearer = await personBearer(f, f.person);
    const archived = await request(f, bearer, "PUT", `/sessions/${chat.id}/archive`, {
      archived: true,
    });
    expect(archived.status, JSON.stringify(archived.json)).toBe(200);
    const page = await call(agent.server, "sessions_list", { detail: "full" });
    expect(page.sessions.find((row: { id: string }) => row.id === chat.id)).toMatchObject({
      archived: true,
    });
    expect(
      JSON.stringify(await call(agent.server, "session_events", { sessionId: chat.id })),
    ).toContain("answer about budget");
  });

  test("only conversation text, whatever the selector or cursor", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.person, "budget");
    const agent = await reader(f);
    const cursor = (selection: Record<string, unknown>) =>
      Buffer.from(
        JSON.stringify({
          v: 2,
          sequence: null,
          offset: 0,
          selection: {
            sessionId: chat.id,
            view: "conversation",
            includeArguments: false,
            includeOutput: false,
            callId: null,
            toolName: null,
            direction: "before",
            after: 0,
            before: null,
            ...selection,
          },
        }),
      ).toString("base64url");
    for (const selection of [
      { view: "tools" },
      { view: "results" },
      { view: "debug" },
      { callId: "call_1" },
      { toolName: "exec_command", includeOutput: true },
      { view: "conversation", toolName: "exec_command" },
      { latest: "completion" },
      { mode: "forensic", payloadMode: "full" },
      { includeTypes: ["agent.toolCall.output"] },
      { includeClasses: ["tool"] },
      { cursor: cursor({ view: "tools", includeOutput: true }) },
      { cursor: cursor({ view: "results" }) },
    ]) {
      // Its own chat too: without the session tools it never had more.
      for (const sessionId of [chat.id, agent.session.id]) {
        if ("cursor" in selection && sessionId !== chat.id) continue;
        await expect(
          call(agent.server, "session_events", { sessionId, ...selection }),
          JSON.stringify(selection),
        ).rejects.toThrow(CONVERSATION_ONLY);
      }
    }
    // Another workspace needs full access, which this session never has.
    await expect(
      call(agent.server, "session_events", {
        sessionId: chat.id,
        workspaceId: crypto.randomUUID(),
      }),
    ).rejects.toThrow("full access");
    for (const args of [
      { includeRelatedWork: true },
      { subject: { namespace: "github", type: "pull_request", canonicalKey: "acme/app#1" } },
    ]) {
      await expect(call(agent.server, "sessions_list", args)).rejects.toThrow(CONVERSATION_ONLY);
    }
  });

  test("gains two tools and keeps the rest; no other session tool reaches a visible chat", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.person, "budget");
    const plain = await reader(f, { agent: PLAIN });
    const agent = await reader(f);
    expect(
      toolNames(agent.server).filter((name) => !toolNames(plain.server).includes(name)),
    ).toEqual(["sessions_list", "session_events"]);
    expect(agent.tools.filter((name) => !plain.tools.includes(name)).sort()).toEqual([
      "session_events",
      "sessions_list",
    ]);
    expect(plain.tools.filter((name) => !agent.tools.includes(name))).toEqual([]);
    for (const kept of ["set_session_title", "wait_for_input", "notify_user", "browser_open"]) {
      expect(agent.tools).toContain(kept as FirstPartyMcpToolName);
    }
    await call(agent.server, "set_session_title", { title: "Decisions" });
    expect(agent.session.agentAccess).toBe("session");

    // Holding a tool by name would not help: the server refuses the target.
    const forbidden: Array<[string, Record<string, unknown>]> = [
      ["session_get", {}],
      ["session_wait", { targets: [{ sessionId: chat.id }], timeoutSeconds: 1 }],
      ["session_queue_message", { message: "hi", text: "hi" }],
      ["session_steer", { message: "hi", text: "hi" }],
      ["session_pause", { reason: "stop" }],
      ["session_resume", {}],
      ["session_human_input_respond", { requestId: crypto.randomUUID(), answers: [] }],
      ["set_other_session_title", { title: "Renamed", session_id: chat.id }],
      [
        "session_set_model",
        {
          model: "scripted-model",
          reasoningEffort: "low",
          idempotencyKey: crypto.randomUUID(),
        },
      ],
    ];
    for (const [name, args] of forbidden) {
      expect(toolNames(agent.server)).not.toContain(name);
      await expect(
        call(agent.everyTool, name, { sessionId: chat.id, ...args }),
        name,
      ).rejects.toThrow(DENIED);
    }
    expect(toolNames(agent.server)).not.toContain("session_create");

    // The MCP endpoint itself, with the worker's signed selection.
    const rpc = async (method: string, params: unknown) => {
      const response = await f.app.request(`/v1/workspaces/${f.workspaceId}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: agent.bearer,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return { status: response.status, text: await response.text() };
    };
    const read = await rpc("tools/call", {
      name: "session_events",
      arguments: { sessionId: chat.id },
    });
    expect(read.text).toContain("answer about budget");
    for (const name of ["session_create", "session_queue_message", "session_get"]) {
      const refused = await rpc("tools/call", {
        name,
        arguments: { sessionId: chat.id, initialMessage: "hi", message: "hi" },
      });
      expect(refused.text, name).toMatch(/not found|not available|unknown/iu);
      expect(refused.text).not.toContain("answer about budget");
    }
  });

  test("every REST session route refuses the attempt for a chat it may read", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.person, "budget");
    const agent = await reader(f);
    const directory = join(import.meta.dir, "../src/routes");
    const routes = new Set<string>();
    for (const file of await readdir(directory)) {
      if (!file.endsWith(".ts")) continue;
      const source = await readFile(join(directory, file), "utf8");
      for (const [, method, path] of source.matchAll(
        /app\.(get|post|put|patch|delete)\(\s*"\/v1\/workspaces\/:workspaceId(\/sessions\/:sessionId[^"]*)"/gu,
      ))
        routes.add(`${method!.toUpperCase()} ${path}`);
    }
    expect(routes.size).toBeGreaterThan(60);
    for (const route of routes) {
      const [method, path] = route.split(" ") as [string, string];
      const target = path
        .replace(":sessionId", chat.id)
        .replace(/:[A-Za-z]+/gu, crypto.randomUUID());
      const response = await request(
        f,
        agent.bearer,
        method,
        target,
        method === "GET" ? undefined : {},
      );
      expect([400, 403, 404, 422], `${route}: ${response.status}`).toContain(response.status);
      expect(JSON.stringify(response.json), route).not.toContain("budget");
    }
    // The ones that read history say "not found", like any chat out of reach.
    for (const suffix of ["", "/events", "/events/stream", "/turns", "/lineage"]) {
      expect((await request(f, agent.bearer, "GET", `/sessions/${chat.id}${suffix}`)).status).toBe(
        404,
      );
    }
    // Discovery routes keep the session's own tree.
    const list = await request(f, agent.bearer, "GET", "/sessions?limit=100");
    expect((list.json as Session[]).map((row) => row.id)).toEqual([agent.session.id]);
    const search = await request(f, agent.bearer, "GET", "/session-message-search?query=budget");
    expect(JSON.stringify(search.json)).not.toContain(chat.id);
    // The Codemode SDK proxy reaches none of them either.
    for (const [path, method] of [
      ["/sessions", "GET"],
      ["/sessions", "POST"],
      [`/sessions/${chat.id}`, "GET"],
      [`/sessions/${chat.id}/events`, "GET"],
      [`/sessions/${chat.id}/events`, "POST"],
      [`/sessions/${chat.id}/control`, "POST"],
      [`/sessions/${chat.id}/fs/read`, "POST"],
      ["/session-message-search", "GET"],
      ["/agent-topology", "GET"],
    ] as const) {
      expect(() =>
        assertConfiguredCodemodeSessionProxyPath(
          agent.session,
          `/v1/workspaces/site-host${path}`,
          method,
        ),
      ).toThrow("does not allow this Codemode SDK operation");
    }
  });

  test("a turn without a person, or a person without sessions:read, keeps the own tree", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.person, "budget");
    const agent = await reader(f);
    await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update session_turns set initiating_human_subject_id = null,
        initiator_kind = 'service', initiator_subject_id = 'service:nightly'
        where id = ${agent.attempt.turnId}`;
    });
    expect(await listed(agent.server)).toEqual(ids(agent.session));
    await expect(call(agent.server, "session_events", { sessionId: chat.id })).rejects.toThrow(
      DENIED,
    );
    await call(agent.server, "session_events", { sessionId: agent.session.id });

    const writer = await reader(f, { permissions: ["workspace:read", "sessions:create"] });
    expect(await listed(writer.server)).toEqual(ids(writer.session));
    await expect(call(writer.server, "session_events", { sessionId: chat.id })).rejects.toThrow(
      DENIED,
    );
  });

  test("an embedding host's own authorization still narrows it", async () => {
    if (!available) return;
    const f = await fixture();
    const allowed = await chatWithHistory(f, f.person, "budget");
    const refused = await chatWithHistory(f, f.person, "launch");
    const agent = await reader(f);
    const scope: SessionAuthorizationListScope = {
      kind: "scoped",
      rootSessionIds: [],
      sessionIds: [allowed.id],
    };
    const operations: string[] = [];
    f.deps.sessionAuthorization = {
      authorizeSession: async ({ target, operation }) => {
        operations.push(operation);
        return target.sessionId === refused.id
          ? { allowed: false, reason: "forbidden" }
          : { allowed: true };
      },
      resolveListScope: async () => scope,
    };
    const server = buildOpenGeniMcpServer(f.deps, agentGrant(f, agent.attempt, agent.tools));
    expect(await listed(server)).toEqual([allowed.id]);
    await call(server, "session_events", { sessionId: allowed.id });
    await expect(call(server, "session_events", { sessionId: refused.id })).rejects.toThrow(DENIED);
    expect(new Set(operations)).toEqual(new Set(["session.events.read"]));
  });

  test("without the opt-in nothing changes; a person turns it on and off for an existing chat", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.person, "budget");
    const plain = await reader(f, { agent: PLAIN });
    expect(plain.session.agent).not.toHaveProperty("readChats");
    expect(plain.tools).not.toContain("sessions_list");
    // Even holding the tools, a session without the opt-in keeps its own tree.
    expect(await listed(plain.everyTool)).toEqual(ids(plain.session));
    await expect(call(plain.everyTool, "session_events", { sessionId: chat.id })).rejects.toThrow(
      DENIED,
    );

    const update = async (bearer: string, agent: AgentConfigRequest) => {
      const current = await request(
        f,
        await personBearer(f, f.person),
        "GET",
        `/sessions/${plain.session.id}`,
      );
      return await request(f, bearer, "PUT", `/sessions/${plain.session.id}/agent`, {
        agent,
        expectedVersion: current.json.toolPolicyVersion ?? 1,
      });
    };
    const byAgent = await update(plain.bearer, { readChats: true });
    expect(byAgent.status).toBe(422);
    expect(JSON.stringify(byAgent.json)).toContain("readChats");
    const person = await personBearer(f, f.person);
    const on = await update(person, { readChats: true });
    expect(on.status, JSON.stringify(on.json)).toBe(200);
    expect(on.json.agent.readChats).toBe(true);
    expect(on.json.agentAccess).toBe("session");
    const tools = signedTools(f, on.json);
    expect(tools).toContain("sessions_list");
    expect(tools).not.toContain("session_get");
    const server = buildOpenGeniMcpServer(f.deps, agentGrant(f, plain.attempt, tools));
    expect(await listed(server)).toEqual(ids(plain.session, chat));

    const off = await update(person, { readChats: false });
    expect(off.json.agent).not.toHaveProperty("readChats");
    expect(signedTools(f, off.json)).not.toContain("sessions_list");
    // The running turn still holds the tool; the server already refuses it.
    await expect(call(server, "session_events", { sessionId: chat.id })).rejects.toThrow(DENIED);
  });

  test("Codemode reaches the turn's own tools only, so no hidden session tool", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.person, "budget");
    const agent = await reader(f);
    // The worker persists exactly the tools this turn was given.
    const { catalog } = createAttemptToolEnvironment({
      scope: { ...claimsOf(agent.attempt), accountId: f.accountId, workspaceId: f.workspaceId },
      generation: 1,
      definitions: agent.tools.map((toolName) => ({
        identity: { serverId: "opengeni", toolName },
        modelName: `opengeni__${toolName}`,
        description: toolName,
        inputSchema: { type: "object" },
        source: "mcp" as const,
        approval: "none" as const,
        execute: async () => ({ content: [] }),
      })),
    });
    await persistAttemptToolCatalog(client.db, catalog);
    const submit = (toolName: string) =>
      request(f, agent.bearer, "POST", "/codemode/calls", {
        operationId: crypto.randomUUID(),
        catalogDigest: catalog.digest,
        identity: { serverId: "opengeni", toolName },
        arguments: { sessionId: chat.id },
      });
    const accepted = await submit("session_events");
    expect(accepted.status, JSON.stringify(accepted.json)).toBe(202);
    for (const toolName of [
      "session_create",
      "session_get",
      "session_queue_message",
      "session_steer",
      "session_pause",
      "session_wait",
    ]) {
      const refused = await submit(toolName);
      expect(refused.status, `${toolName}: ${JSON.stringify(refused.json)}`).toBeGreaterThanOrEqual(
        400,
      );
      expect(refused.status).toBeLessThan(500);
    }
  });

  test("is refused together with the session tools, whichever comes first", async () => {
    if (!available) return;
    const f = await fixture();
    const person = await personBearer(f, f.person, [
      ...PERSON_PERMISSIONS,
      "scheduled_tasks:manage",
    ]);
    const both = { capabilities: "all", readChats: true } as const;
    const refused = (answer: { status: number; json: unknown }) => {
      expect(answer.status, JSON.stringify(answer.json)).toBe(422);
      expect(JSON.stringify(answer.json)).toContain("readChats is for an agent without");
    };
    refused(
      await request(f, person, "POST", "/sessions", {
        initialMessage: "hi",
        model: "scripted-model",
        agent: both,
      }),
    );
    refused(
      await request(f, person, "POST", "/scheduled-tasks", {
        name: "Both",
        schedule: { type: "interval", everySeconds: 3_600 },
        runMode: "new_session_per_run",
        agentConfig: { prompt: "Summarize.", agent: both },
      }),
    );
    const update = async (session: Session, agent: AgentConfigRequest) => {
      const now = await request(f, person, "GET", `/sessions/${session.id}`);
      return await request(f, person, "PUT", `/sessions/${session.id}/agent`, {
        agent,
        expectedVersion: now.json.toolPolicyVersion ?? 1,
      });
    };
    const helper = await createChat(f, f.person, "hi", { agent: { capabilities: "all" } });
    refused(await update(helper, { readChats: true }));
    const swapped = await update(helper, {
      ...READER,
    });
    expect(swapped.status, JSON.stringify(swapped.json)).toBe(200);
    expect(signedTools(f, swapped.json)).toContain("sessions_list");
    expect(signedTools(f, swapped.json)).not.toContain("session_create");
    refused(await update(helper, { capabilities: "all" }));
    const back = await update(helper, { capabilities: "all", readChats: false });
    expect(back.status, JSON.stringify(back.json)).toBe(200);
    expect(back.json.agent).not.toHaveProperty("readChats");
  });

  test("an agent never gives it to a child, a schedule or itself", async () => {
    if (!available) return;
    const f = await fixture();
    const plain = await reader(f, { agent: { capabilities: "all" } });
    const child = await request(f, plain.bearer, "POST", "/sessions", {
      initialMessage: "child work",
      agent: READER,
    });
    expect(child.status, JSON.stringify(child.json)).toBe(422);
    expect(JSON.stringify(child.json)).toContain("a child session can't use readChats");
    const schedule = await request(f, plain.bearer, "POST", "/scheduled-tasks", {
      name: "Reader",
      schedule: { type: "interval", everySeconds: 3_600 },
      runMode: "new_session_per_run",
      agentConfig: { prompt: "Summarize.", agent: READER },
    });
    expect(schedule.status, JSON.stringify(schedule.json)).toBe(422);
    expect(JSON.stringify(schedule.json)).toContain("agent.readChats");

    // Full access runs app actions as the person, and still not this one here.
    await shared!.admin`update organization_memberships set role = 'admin'
      where account_id = ${f.accountId} and subject_id = ${f.person}`;
    await shared!.admin`insert into auth_users (id, name, email, email_verified)
      values (${f.person.slice("user:".length)}, 'Person', ${`${crypto.randomUUID()}@example.test`}, true)`;
    const lookup = await reader(f, { agent: PLAIN });
    const other = await createChat(f, f.person, "another chat", { agent: PLAIN });
    await setOrganizationAgentAdminAccess(client.db, {
      organizationId: f.accountId,
      actorSubjectId: f.person,
      sessionAdminAccessAllowed: true,
    });
    await grantSessionAdminAccess(client.db, {
      organizationId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId: lookup.session.id,
      actorSubjectId: f.person,
      durationHours: 1,
    });
    const switchOn = async (sessionId: string) => {
      const response = await f.app.request(`/v1/workspaces/${f.workspaceId}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: lookup.bearer,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "admin_action_call",
            arguments: {
              id: "updateSessionAgent",
              pathParameters: { workspaceId: f.workspaceId, sessionId },
              query: {},
              body: { agent: { readChats: true }, expectedVersion: 1 },
            },
          },
        }),
      });
      return await response.text();
    };
    for (const id of [lookup.session.id, lookup.session.id.toUpperCase()]) {
      const refused = await switchOn(id);
      expect(refused).toContain("422");
      expect(refused).toContain("an agent can't turn on readChats for its own session");
    }
    expect(
      (await getSession(client.db, f.workspaceId, lookup.session.id))!.agent,
    ).not.toHaveProperty("readChats");
    // Proof that the refusal is about its own session, not the action.
    await switchOn(other.id);
    expect((await getSession(client.db, f.workspaceId, other.id))!.agent).toHaveProperty(
      "readChats",
      true,
    );
  });

  test("never surfaces another chat's work claims or goal", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await createChat(f, f.colleague, "question about launch");
    const attempt = await liveAttempt(f, chat.id);
    await upsertWorkClaim(client.db, {
      ...claimsOf(attempt),
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      operationId: crypto.randomUUID(),
      expectedRevision: 0,
      subjectNamespace: "github",
      subjectType: "pull_request",
      canonicalKey: "acme/app#4711",
      role: "working",
    });
    await createSessionGoal(client.db, {
      accountId: f.accountId,
      workspaceId: f.workspaceId,
      sessionId: chat.id,
      text: "Zanzibar rollout",
      createdBy: "api",
    });
    const agent = await reader(f);
    // The words match for a session that holds the full tools.
    const full = await reader(f, { agent: { capabilities: "all" }, agentAccess: "workspace" });
    for (const query of ["acme/app#4711", "Zanzibar rollout"]) {
      expect(await listed(full.server, { query })).toEqual([chat.id]);
      expect(await listed(agent.server, { query }), query).toEqual([]);
    }
    for (const detail of ["compact", "full"]) {
      const page = await call(agent.server, "sessions_list", { detail, includeLastMessage: true });
      expect(page.sessions.map((row: { id: string }) => row.id)).toContain(chat.id);
      expect(JSON.stringify(page)).not.toMatch(/Zanzibar|4711/u);
    }
  });

  test.each(["downgrade", "suspension", "removal"] as const)(
    "a %s ends it on the next call and for the next turn the platform starts",
    async (kind) => {
      if (!available) return;
      const f = await fixture();
      const chat = await chatWithHistory(f, f.colleague, "launch");
      const agent = await reader(f);
      const serve = (attempt: Attempt) =>
        buildOpenGeniMcpServer(f.deps, agentGrant(f, attempt, agent.tools));
      const reaches = async (attempt: Attempt, expected: boolean) => {
        const server = serve(attempt);
        const read = call(server, "session_events", { sessionId: chat.id });
        if (expected) expect(JSON.stringify(await read)).toContain("answer about launch");
        else await expect(read).rejects.toThrow(DENIED);
        expect(await listed(server)).toEqual(
          expected ? ids(agent.session, chat) : ids(agent.session),
        );
      };
      const change = async (lost: boolean) => {
        if (kind === "downgrade") {
          await shared!.admin`update workspace_memberships
            set permissions = ${shared!.admin.json(["workspace:admin"])}
            where workspace_id = ${f.workspaceId} and subject_id = ${f.colleague}`;
          const manager = await personBearer(f, f.colleague, [
            ...PERSON_PERMISSIONS,
            "workspace:admin",
            "members:manage",
          ]);
          const changed = await request(
            f,
            manager,
            "PATCH",
            `/members/${encodeURIComponent(f.person)}`,
            {
              permissions: lost ? ["workspace:read", "sessions:create"] : PERSON_PERMISSIONS,
            },
          );
          expect(changed.status, JSON.stringify(changed.json)).toBe(200);
          return;
        }
        await shared!.admin.begin(async (tx) => {
          await tx`set local session_replication_role = replica`;
          if (kind === "suspension")
            await tx`update organization_memberships set status = ${lost ? "suspended" : "active"}
              where account_id = ${f.accountId} and subject_id = ${f.person}`;
          else if (lost)
            await tx`delete from workspace_memberships
              where workspace_id = ${f.workspaceId} and subject_id = ${f.person}`;
          else
            await tx`insert into workspace_memberships
              (account_id, workspace_id, subject_id, role, permissions)
              values (${f.accountId}, ${f.workspaceId}, ${f.person}, 'member',
                ${tx.json(PERSON_PERMISSIONS)})`;
        });
      };
      // Mid-turn, both ways.
      await reaches(agent.attempt, true);
      await change(true);
      await reaches(agent.attempt, false);
      await change(false);
      await reaches(agent.attempt, true);
      await completeTurn(f, agent.attempt);
      // The platform's own turn acts for the same person...
      const continued = await goalContinuation(f, agent.attempt);
      await reaches(continued, true);
      await completeTurn(f, continued);
      // ...and starts with what they have by then.
      await change(true);
      let next: Attempt | null = null;
      try {
        next = await goalContinuation(f, continued);
      } catch (error) {
        // Nothing starts for someone who can no longer work here at all.
        expect(kind).not.toBe("downgrade");
        expect(String(error)).toMatch(/turn was not claimed|session\.turn\.attempt_claimed/u);
      }
      if (next) await reaches(next, false);
    },
  );

  test("a person's narrower token holds, also in a turn the platform starts", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.colleague, "launch");
    // Their membership has sessions:read; the app's token for this chat did not.
    const agent = await reader(f, { permissions: ["workspace:read", "sessions:create"] });
    await completeTurn(f, agent.attempt);
    const continued = await goalContinuation(f, agent.attempt);
    const server = buildOpenGeniMcpServer(f.deps, agentGrant(f, continued, agent.tools));
    expect(await listed(server)).toEqual(ids(agent.session));
    await expect(call(server, "session_events", { sessionId: chat.id })).rejects.toThrow(DENIED);
  });

  test("a person who never wrote in the chat gives it no reach, scheduled or not", async () => {
    if (!available) return;
    const f = await fixture();
    const app = await embeddingApp(f);
    const [person, colleague] = [await app.person(), await app.person()];
    const chat = await chatWithHistory(f, f.colleague, "launch");
    const talk = await person.create(READER);
    await completeTurn(f, await liveAttempt(f, talk.id));
    /** Serves the chat's next turn, after checking who it acts for. */
    const next = async (session: Session, actsFor: string) => {
      const attempt = await liveAttempt(f, session.id);
      const [turn] = await shared!.admin`select source, initiating_human_subject_id as person
        from session_turns where id = ${attempt.turnId}`;
      expect(turn!.person).toBe(actsFor);
      return {
        source: turn!.source as string,
        attempt,
        server: buildOpenGeniMcpServer(f.deps, agentGrant(f, attempt, signedTools(f, session))),
      };
    };
    // A colleague's schedule in the person's shared chat acts for the colleague.
    const into = {
      runMode: "existing_session",
      targetSessionId: talk.id,
      agentConfig: { prompt: "What is new?" },
    };
    await scheduledRun(f, colleague.headers, into);
    const theirs = await next(talk, colleague.subjectId);
    expect(theirs.source).not.toBe("user");
    expect(await listed(theirs.server)).toEqual(ids(talk));
    await expect(call(theirs.server, "session_events", { sessionId: chat.id })).rejects.toThrow(
      DENIED,
    );
    await completeTurn(f, theirs.attempt);
    // The person's own schedule there reads as far as their message did.
    await scheduledRun(f, person.headers, into);
    const own = await next(talk, person.subjectId);
    expect(await listed(own.server)).toEqual(ids(talk, chat));
    await completeTurn(f, own.attempt);

    // A run in its own new chat: nobody has written there yet.
    const run = await scheduledRun(f, person.headers, {
      agentConfig: { prompt: "Summarize.", agent: READER },
    });
    expect(run.agent?.readChats).toBe(true);
    const first = await next(run, person.subjectId);
    expect(await listed(first.server)).toEqual(ids(run));
    await expect(call(first.server, "session_events", { sessionId: chat.id })).rejects.toThrow(
      DENIED,
    );
    await completeTurn(f, first.attempt);
    await person.post(`/sessions/${run.id}/events`, {
      type: "user.message",
      payload: { text: "And the launch?" },
    });
    const answered = await next(run, person.subjectId);
    expect(await listed(answered.server)).toEqual(ids(run, talk, chat));
  });

  test("works in a Personal workspace, and for people only the host's token vouches for", async () => {
    if (!available) return;
    const f = await fixture();
    const [personal] = await shared!.admin<{ id: string }[]>`
      select personal_workspace_id as id from organization_memberships
      where account_id = ${f.accountId} and subject_id = ${f.person}`;
    const home: Fixture = { ...f, workspaceId: personal!.id };
    const note = await chatWithHistory(home, f.person, "diary");
    const own = await reader(home);
    expect(await listed(own.server)).toEqual(ids(own.session, note));
    await shared!.admin.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update organization_memberships set status = 'suspended'
        where account_id = ${f.accountId} and subject_id = ${f.person}`;
    });
    expect(await listed(own.server)).toEqual(ids(own.session));

    // No row anywhere: their own list accepts the token alone, so this does too.
    const guest: Fixture = { ...f, person: `host:guest-${crypto.randomUUID()}` };
    const chat = await chatWithHistory(guest, guest.person, "order");
    const hidden = await chatWithHistory(f, f.colleague, "salary");
    await setPrivate(hidden.id, f.colleague);
    const agent = await reader(guest);
    const native = await request(
      guest,
      await personBearer(guest, guest.person),
      "GET",
      "/sessions?limit=100",
    );
    expect((native.json as Session[]).map((row) => row.id).sort()).toEqual(
      ids(agent.session, chat),
    );
    expect(await listed(agent.server)).toEqual(ids(agent.session, chat));
    await expect(call(agent.server, "session_events", { sessionId: hidden.id })).rejects.toThrow(
      DENIED,
    );

    // As documented: their message keeps counting in turns nobody sends, a
    // membership row decides only while it exists, and a schedule they save
    // acts for nobody.
    const serve = (attempt: Attempt) =>
      buildOpenGeniMcpServer(f.deps, agentGrant(f, attempt, agent.tools));
    await completeTurn(f, agent.attempt);
    const goal = await goalContinuation(f, agent.attempt);
    expect(await listed(serve(goal))).toEqual(ids(agent.session, chat));
    await shared!.admin`insert into workspace_memberships
      (account_id, workspace_id, subject_id, permissions) values
      (${f.accountId}, ${f.workspaceId}, ${guest.person},
       ${shared!.admin.json(["workspace:read"])})`;
    expect(await listed(serve(goal))).toEqual(ids(agent.session));
    await shared!.admin`delete from workspace_memberships
      where workspace_id = ${f.workspaceId} and subject_id = ${guest.person}`;
    expect(await listed(serve(goal))).toEqual(ids(agent.session, chat));
    await completeTurn(f, goal);
    const authorization = await personBearer(guest, guest.person, [
      ...PERSON_PERMISSIONS,
      "scheduled_tasks:manage",
      "scheduled_tasks:run",
    ]);
    await scheduledRun(
      f,
      { authorization },
      {
        runMode: "existing_session",
        targetSessionId: agent.session.id,
        agentConfig: { prompt: "What is new?" },
      },
    );
    const scheduled = await liveAttempt(f, agent.session.id);
    expect(await listed(serve(scheduled))).toEqual(ids(agent.session));
  });

  test("an app's own users (asUser) read with their live membership", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.colleague, "launch");
    const user = await (await embeddingApp(f)).person();
    const session = await user.create(READER);
    const server = buildOpenGeniMcpServer(
      f.deps,
      agentGrant(f, await liveAttempt(f, session.id), signedTools(f, session)),
    );
    expect(await listed(server)).toEqual(ids(session, chat));
    await shared!.admin`update workspace_memberships
      set permissions = ${shared!.admin.json(["workspace:read", "sessions:create"])}
      where workspace_id = ${f.workspaceId} and subject_id = ${user.subjectId}`;
    expect(await listed(server)).toEqual(ids(session));
    await expect(call(server, "session_events", { sessionId: chat.id })).rejects.toThrow(DENIED);
  });
});
