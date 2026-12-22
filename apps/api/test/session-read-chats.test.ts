import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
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
  appendSessionEvents,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  persistAttemptToolCatalog,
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
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
  };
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
    metadata: { ...attempt, firstPartyMcpTools: [...tools] },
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
    ...attempt,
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
    await expect(
      call(agent.server, "session_events", {
        sessionId: chat.id,
        workspaceId: crypto.randomUUID(),
      }),
    ).rejects.toThrow(CONVERSATION_ONLY);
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

  test("with its own session tools on, a reader keeps them for its tree and only reads elsewhere", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.person, "budget");
    const agent = await reader(f, { agent: { capabilities: "all", readChats: true } });
    expect(agent.tools).toContain("session_create");
    await call(agent.server, "session_events", { sessionId: agent.session.id, view: "tools" });
    await call(agent.server, "session_events", { sessionId: chat.id });
    await expect(
      call(agent.server, "session_events", { sessionId: chat.id, view: "tools" }),
    ).rejects.toThrow(CONVERSATION_ONLY);
    await expect(call(agent.server, "session_get", { sessionId: chat.id })).rejects.toThrow(DENIED);
    await expect(
      call(agent.server, "session_queue_message", { sessionId: chat.id, message: "hi" }),
    ).rejects.toThrow(DENIED);
  });

  test("Codemode reaches the turn's own tools only, so no hidden session tool", async () => {
    if (!available) return;
    const f = await fixture();
    const chat = await chatWithHistory(f, f.person, "budget");
    const agent = await reader(f);
    // The worker persists exactly the tools this turn was given.
    const { catalog } = createAttemptToolEnvironment({
      scope: { ...agent.attempt, accountId: f.accountId, workspaceId: f.workspaceId },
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

  test("an agent cannot hand chat reading to a child or a schedule it lacks it for", async () => {
    if (!available) return;
    const f = await fixture();
    const parentOf = (agent: AgentConfigRequest) => reader(f, { agent });
    const child = (bearer: string, agent?: AgentConfigRequest) =>
      request(f, bearer, "POST", "/sessions", {
        initialMessage: "child work",
        ...(agent ? { agent } : {}),
      });
    const schedule = (bearer: string, name: string) =>
      request(f, bearer, "POST", "/scheduled-tasks", {
        name,
        schedule: { type: "interval", everySeconds: 3_600 },
        runMode: "new_session_per_run",
        agentConfig: { prompt: "Summarize.", agent: { readChats: true } },
      });
    const plain = await parentOf({ capabilities: "all" });
    const widened = await child(plain.bearer, { readChats: true });
    expect(widened.status).toBe(422);
    expect(JSON.stringify(widened.json)).toContain("readChats");
    expect((await child(plain.bearer)).json.agent).not.toHaveProperty("readChats");
    const refused = await schedule(plain.bearer, "Plain");
    expect(refused.status, JSON.stringify(refused.json)).toBe(422);
    expect(JSON.stringify(refused.json)).toContain("agent.readChats");

    const holder = await parentOf({ capabilities: "all", readChats: true });
    const inherited = await child(holder.bearer);
    expect(inherited.status, JSON.stringify(inherited.json)).toBe(202);
    expect(inherited.json.agent.readChats).toBe(true);
    expect((await child(holder.bearer, { readChats: false })).json.agent).not.toHaveProperty(
      "readChats",
    );
    const saved = await schedule(holder.bearer, "Reader");
    expect(saved.status, JSON.stringify(saved.json)).toBeLessThan(300);
    // A person or the managing app may set it on a schedule.
    const byPerson = await schedule(
      await personBearer(f, f.person, [...PERSON_PERMISSIONS, "scheduled_tasks:manage"]),
      "Person",
    );
    expect(byPerson.status, JSON.stringify(byPerson.json)).toBeLessThan(300);
  });
});
