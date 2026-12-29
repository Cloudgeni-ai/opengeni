import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  organizationAccessPresetPermissions,
  type OrganizationWorkspaceScope,
  WORKSPACE_ADMIN_ROLE_PERMISSIONS,
} from "@opengeni/contracts";
import {
  type ApiRouteDeps,
  createWorkspaceEventSource,
  runEventSourceFeedStep,
  type SessionWorkflowClient,
  signStandardWebhook,
  stampDelegatedHumanAuthorization,
} from "@opengeni/core";
import {
  activateSessionRealtimeConnectionInTransaction,
  addSessionSystemUpdate,
  addSessionSystemUpdateWithSourceMutation,
  applySessionTurnSettlement,
  claimEventTriggerDispatch,
  claimPendingSessionSystemUpdateOutbox,
  claimSessionRealtimeConnectionInTransaction,
  claimSessionWorkForAttempt,
  completeSessionRealtimeConnectionInTransaction,
  createDb,
  createManagedOrganization,
  createSession,
  createSessionGoal,
  createWorkspace,
  createWorkspaceArtifact,
  type DbClient,
  eventOccurrenceProducerKey,
  getSessionGoal,
  markEventOccurrenceStarted,
  markSessionSystemUpdateOutboxDeliveredInTransaction,
  materializeGoalContinuation,
  recordSkippedContextCompaction,
  resolveSessionAppActionAuthority,
  sendAgentMessageInTransaction,
  sessionSystemUpdateOutboxKindPayload,
  setScheduledTaskEvents,
  setSessionGoalStatus,
  settleSessionIdleWithParentOutbox,
  steerAgentSessionInTransaction,
  updateSessionGoalWithEvent,
  withWorkspaceSessionActivityRls,
} from "@opengeni/db";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import { createScheduledTaskActivities } from "../../worker/src/activities/scheduled-tasks/activities";
import type { ControlActivityServices } from "../../worker/src/activities/types";
import { type AppDependencies, createApp } from "../src/app";
import { settleDeferredManagedAuthEmails } from "../src/auth/managed-auth-deferred-email";
import { goalLimitedByCaller } from "../src/goal-caller";
import { buildOpenGeniMcpServer } from "../src/mcp/server";

/* End to end through the real app and PostgreSQL: full access given to a chat
   reaches further than a personal key or connected agent limited to selected
   workspaces, so what such a credential sends, and the work that starts, never
   uses it. The person signed in, their unlimited credentials and what they do
   from their own chat keep it. */

setDefaultTimeout(120_000);
const origin = "http://opengeni.test";
const FULL = organizationAccessPresetPermissions("full");
const noop = async () => undefined;

let shared: SharedTestDatabase;
let client: DbClient;
let app: ReturnType<typeof createApp>;
let dependencies: AppDependencies;
let owner: { cookie: string; subjectId: string };
let organizationId: string;
let workspaceId: string;
let limitedKey: Caller;
let unlimitedKey: Caller;

type Result = { status: number; body: any };
type Caller = (method: string, path: string, body?: unknown) => Promise<Result>;
type Level = "admin-access" | "workspace-access";
type Claimed = { sessionId: string; turnId: string; triggerEventId: string; attemptId: string };

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("limited-credential-full-access");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl, { max: 8 });
  dependencies = {
    settings: testSettings({
      databaseUrl: shared.adminUrl,
      productAccessMode: "managed",
      betterAuthSecret: "limited-credential-full-access-secret-32b",
      publicBaseUrl: origin,
      sandboxBackend: "none",
      mcpServers: [
        { id: "opengeni", name: "Opengeni", url: `${origin}/mcp`, cacheToolsList: false },
      ],
      eventTriggersEnabled: true,
      environmentsEncryptionKey: randomBytes(32).toString("base64"),
      // A credit-billed voice model: API keys can't use connected subscriptions.
      azureLiveEndpoint: "https://voice.example.test",
      azureLiveApiKey: "synthetic-azure-key",
    }),
    db: client.db,
    bus: new MemoryEventBus(),
    workflowClient: {
      signalUserMessage: noop,
      wakeSessionWorkflow: noop,
      requestSessionWorkflowWakeDispatch: noop,
      signalApprovalDecision: noop,
      signalSessionControl: noop,
      syncScheduledTask: noop,
    } as unknown as SessionWorkflowClient,
    objectStorage: {} as never,
    documentIndexer: { indexDocument: async () => null } as never,
  };
  app = createApp(dependencies);
  const email = `limited-${crypto.randomUUID()}@example.test`;
  const password = "password1234";
  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  await post("/v1/auth/sign-up/email", { name: "Maja Berg", email, password });
  await settleDeferredManagedAuthEmails();
  await shared.admin`update auth_users set email_verified = true where email = ${email}`;
  const signedInResponse = await post("/v1/auth/sign-in/email", {
    email,
    password,
    rememberMe: true,
  });
  const cookie = signedInResponse.headers
    .getSetCookie()
    .find((value) => value.includes("better-auth.session_token="))!
    .split(";", 1)[0]!;
  const [user] = await shared.admin<
    { id: string }[]
  >`select id from auth_users where email = ${email}`;
  owner = { cookie, subjectId: `user:${user!.id}` };
  organizationId = (
    await createManagedOrganization(client.db, {
      subjectId: owner.subjectId,
      subjectLabel: email,
      name: "Acme Robotics",
      operationId: crypto.randomUUID(),
    })
  ).organization.id;
  workspaceId = await ownersWorkspace("Acme");
  const allowed = await signedIn(
    "PATCH",
    `/v1/organizations/${organizationId}/agent-admin-access`,
    {
      sessionAdminAccessAllowed: true,
    },
  );
  expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
  limitedKey = await personalKey(only());
  unlimitedKey = await personalKey({ kind: "all" });
}, 180_000);

afterAll(async () => {
  await client?.close().catch(() => undefined);
  await shared?.release();
}, 60_000);

async function ownersWorkspace(name: string): Promise<string> {
  const { id } = await createWorkspace(client.db, { accountId: organizationId, name });
  await shared.admin`
    insert into workspace_memberships (
      account_id, workspace_id, subject_id, subject_label, role, permissions
    ) values (
      ${organizationId}, ${id}, ${owner.subjectId}, 'Maja Berg', 'admin',
      ${shared.admin.json([...WORKSPACE_ADMIN_ROLE_PERMISSIONS])}
    ) on conflict (workspace_id, subject_id) do nothing`;
  return id;
}

const only = (): OrganizationWorkspaceScope => ({ kind: "selected", workspaceIds: [workspaceId] });

function http(headers: Record<string, string>): Caller {
  return async (method, path, body) => {
    const response = await app.request(path, {
      method,
      headers: { ...headers, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
}

/** The owner signed in to the app. */
const signedIn: Caller = (...args) =>
  http({ cookie: owner.cookie, origin, "sec-fetch-site": "same-origin" })(...args);

async function personalKey(workspaceScope: OrganizationWorkspaceScope): Promise<Caller> {
  const made = await signedIn("POST", `/v1/organizations/${organizationId}/personal-api-keys`, {
    name: `Personal ${crypto.randomUUID().slice(0, 8)}`,
    access: { preset: "custom", permissions: FULL, workspaceScope },
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return http({ authorization: `Bearer ${made.body.token}` });
}

/** The owner's connected agent, or the owner acting from their own chat. */
function agent(
  workspaceScope: OrganizationWorkspaceScope,
  options: { personInChat?: boolean; ownChat?: boolean } = {},
): Caller {
  return async (method, path, body) => {
    const text = body === undefined ? undefined : JSON.stringify(body);
    const request = new Request(`${origin}${path}`, {
      method,
      // With its length declared, the app keeps this stamped request as it is.
      headers: {
        "content-type": "application/json",
        ...(text === undefined ? {} : { "content-length": String(Buffer.byteLength(text)) }),
      },
      ...(text === undefined ? {} : { body: text }),
    });
    stampDelegatedHumanAuthorization(
      request,
      {
        organizationId,
        subjectId: owner.subjectId,
        permissions: [...FULL],
        workspaceScope,
      },
      options,
    );
    const response = await app.fetch(request);
    const answer = await response.text();
    return { status: response.status, body: answer ? JSON.parse(answer) : null };
  };
}

const sessionPath = (sessionId: string) => `/v1/workspaces/${workspaceId}/sessions/${sessionId}`;

/** The owner's chat, with nothing queued. */
async function chat(
  level: Level | null = "admin-access",
  parentSessionId?: string,
  startedBy?: Awaited<ReturnType<typeof next>>,
) {
  const session = await createSession(client.db, {
    accountId: organizationId,
    workspaceId,
    initialMessage: "look after this workspace",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
    createdBy: { kind: "subject", subjectId: owner.subjectId },
    ...(parentSessionId ? { parentSessionId } : {}),
    ...(startedBy ? { createdByActor: agentActor(startedBy) } : {}),
  });
  if (level) await giveFullAccess(session.id, level);
  return session.id;
}

async function giveFullAccess(sessionId: string, level: Level = "admin-access") {
  const given = await signedIn("PUT", `${sessionPath(sessionId)}/${level}`, {});
  expect(given.status, JSON.stringify(given.body)).toBe(200);
}

async function send(caller: Caller, sessionId: string, text = "invite my daughter") {
  const sent = await caller("POST", `${sessionPath(sessionId)}/events`, {
    type: "user.message",
    payload: { text },
  });
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  return sent.body;
}

async function tryClaim(sessionId: string) {
  const attemptId = crypto.randomUUID();
  const claim = await claimSessionWorkForAttempt(client.db, workspaceId, {
    sessionId,
    workflowId: `session-${sessionId}`,
    workflowRunId: crypto.randomUUID(),
    dispatchId: crypto.randomUUID(),
    attemptId,
    trigger: { kind: "next" },
  });
  return { claim, attemptId };
}

/** The chat's next turn, as the worker starts it. */
async function next(sessionId: string) {
  const { claim, attemptId } = await tryClaim(sessionId);
  if (claim.action !== "claimed") throw new Error(`turn was not claimed: ${claim.reason}`);
  return {
    sessionId,
    turnId: claim.turn.id,
    triggerEventId: claim.turn.triggerEventId,
    attemptId,
    executionGeneration: claim.turn.executionGeneration,
  };
}

async function finish(turn: Claimed) {
  await applySessionTurnSettlement(client.db, workspaceId, {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    triggerEventId: turn.triggerEventId,
    attemptId: turn.attemptId,
    turnStatus: "completed",
    sessionStatus: "idle",
    activeTurnId: null,
    events: [{ type: "turn.started", payload: { turnId: turn.turnId } }],
  });
}

/** As whom app actions run in the turn: full_access, workspace_access, or less. */
async function reach(turn: Claimed) {
  const { kind } = await resolveSessionAppActionAuthority(client.db, {
    accountId: organizationId,
    workspaceId,
    sessionId: turn.sessionId,
    turnId: turn.turnId,
  });
  return kind === "full_access" || kind === "workspace_access" ? kind : "limited";
}

/** The turn stops to ask the person, or for an approval. */
async function stopFor(turn: Claimed, what: "question" | "approval") {
  const id = crypto.randomUUID();
  const request = {
    id,
    toolCallId: "call-question",
    questions: [{ id: "who", kind: "text" as const, prompt: "Who?", required: true }],
    allowSkip: false,
  };
  const approvals = [{ id, name: "send_email" }];
  const settled = await applySessionTurnSettlement(client.db, workspaceId, {
    sessionId: turn.sessionId,
    turnId: turn.turnId,
    triggerEventId: turn.triggerEventId,
    attemptId: turn.attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: turn.turnId,
    runState: {
      serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
      pendingApprovals: what === "approval" ? approvals : [],
      humanInputRequests: what === "question" ? [{ ...request, expiresAt: null }] : [],
    },
    events: [
      what === "question"
        ? {
            type: "session.humanInput.requested",
            payload: { request: { ...request, toolCallId: undefined, expiresAt: null } },
          }
        : { type: "session.requiresAction", payload: { approvals } },
      { type: "session.status.changed", payload: { status: "requires_action" } },
    ],
  });
  expect(settled.action).toBe("settled");
  return id;
}

const answer = {
  outcome: "answered" as const,
  answers: [{ questionId: "who", values: ["Invite everyone"] }],
};

/** One of the chat's own tools, called by the agent of a running turn. */
async function useTool(
  turn: Awaited<ReturnType<typeof next>>,
  name: string,
  args: Record<string, unknown>,
  options: { mayFail?: boolean } = {},
) {
  const { type: _type, ...attempt } = agentActor(turn);
  const server = buildOpenGeniMcpServer(
    dependencies as unknown as ApiRouteDeps,
    {
      accountId: organizationId,
      workspaceId,
      subjectId: "worker:first-party-mcp",
      permissions: [
        "workspace:read",
        "sessions:read",
        "sessions:create",
        "sessions:control",
        "goals:manage",
      ],
      principalKind: "agent_attempt",
      metadata: { delegated: true, firstPartyMcpTools: [name], ...attempt },
    },
    {
      // Offered to every turn here: whether an action runs is decided when it is called.
      appActions: {
        access: { origin, dispatch: async (request: Request) => await app.fetch(request) },
        startedByPerson: true,
        fullAccess: true,
        inWorkspaceOnly: false,
      },
    },
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "limited-credential-test", version: "1" });
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  const result = (await mcp.callTool({ name, arguments: args })) as {
    isError?: boolean;
    content: { text?: string }[];
  };
  await mcp.close();
  await server.close();
  const text = result.content.map((item) => item.text ?? "").join("\n");
  if (!options.mayFail) expect(result.isError ?? false, text).toBe(false);
  return text;
}

function continueGoal(sessionId: string) {
  return materializeGoalContinuation(client.db, {
    accountId: organizationId,
    workspaceId,
    sessionId,
    workflowId: `session-${sessionId}`,
    defaultMaxAutoContinuations: null,
    budgetBlocked: null,
    policy: {
      model: "scripted-model",
      reasoningEffort: "low",
      latencyMode: "standard",
      tools: [],
      sandboxBackend: "none",
    },
    prompt: (goal, count) => `continue ${goal.text} (${count})`,
  });
}

async function giveGoal(sessionId: string) {
  await createSessionGoal(client.db, {
    accountId: organizationId,
    workspaceId,
    sessionId,
    text: "Keep the list short.",
    createdBy: "api",
  });
}

const agentActor = (turn: Awaited<ReturnType<typeof next>>) => ({
  type: "agent_attempt" as const,
  sessionId: turn.sessionId,
  turnId: turn.turnId,
  attemptId: turn.attemptId,
  executionGeneration: turn.executionGeneration,
});

async function tell(
  from: Awaited<ReturnType<typeof next>>,
  targetSessionId: string,
  how: "message" | "steer" = "message",
) {
  await withWorkspaceSessionActivityRls(client.db, workspaceId, (db) =>
    db.transaction(async (tx) => {
      const command = {
        accountId: organizationId,
        workspaceId,
        targetSessionId,
        actor: agentActor(from),
        operationKey: crypto.randomUUID(),
      };
      if (how === "message") {
        await sendAgentMessageInTransaction(tx as unknown as typeof db, {
          ...command,
          text: "Please look at this",
        });
      } else {
        await steerAgentSessionInTransaction(tx as unknown as typeof db, {
          ...command,
          instruction: "Please look at this first",
        });
      }
    }),
  );
}

/** The chat's idle boundary, and its result arriving in its parent chat. */
async function report(childSessionId: string) {
  await settleSessionIdleWithParentOutbox(client.db, workspaceId, childSessionId);
  let delivered = 0;
  for (const row of await claimPendingSessionSystemUpdateOutbox(client.db, 1_000)) {
    if (row.sourceSessionId !== childSessionId) continue;
    delivered += 1;
    await addSessionSystemUpdateWithSourceMutation(
      client.db,
      {
        accountId: row.accountId,
        workspaceId: row.workspaceId,
        sessionId: row.targetSessionId,
        ...sessionSystemUpdateOutboxKindPayload(row),
        classification: row.classification,
        sourceId: row.sourceId,
        dedupeKey: row.dedupeKey,
        summary: row.summary,
        lineage: row.lineage,
        personalConnectionDelegations: row.personalConnectionDelegations,
        xaiProviderAccountAuthoritySnapshot: row.xaiProviderAccountAuthoritySnapshot,
      },
      async (tx) => {
        await markSessionSystemUpdateOutboxDeliveredInTransaction(tx, row);
      },
    );
  }
  expect(delivered).toBe(1);
}

/** A live call in the chat; the provider's part of connecting is done here. */
async function call(caller: Caller, sessionId: string) {
  const proof = {
    browserInstanceId: `browser-${crypto.randomUUID()}`,
    ownerKey: `owner-key-${crypto.randomUUID()}-${crypto.randomUUID()}`,
  };
  const path = `${sessionPath(sessionId)}/realtime`;
  const started = await caller("POST", path, {
    ...proof,
    operationId: crypto.randomUUID(),
    model: "opengeni-azure/gpt-live-1",
  });
  expect(started.status, JSON.stringify(started.body)).toBeLessThan(300);
  const realtimeId: string = started.body.mode.id;
  const transaction = <T>(fn: Parameters<typeof withWorkspaceSessionActivityRls<T>>[2]) =>
    withWorkspaceSessionActivityRls(client.db, workspaceId, fn);
  const owned = {
    workspaceId,
    sessionId,
    realtimeId,
    ownerSubjectId: owner.subjectId,
    ...proof,
    expectedVersion: started.body.mode.version as number,
    expectedConnectionEpoch: 1,
    operationId: crypto.randomUUID(),
  };
  const { connection } = await transaction((tx) =>
    claimSessionRealtimeConnectionInTransaction(tx, { ...owned, rotate: false }),
  );
  const connected = {
    ...owned,
    connectionId: connection.id,
    connectionEpoch: connection.connectionEpoch,
  };
  await transaction((tx) =>
    completeSessionRealtimeConnectionInTransaction(tx, {
      ...connected,
      sdpAnswer: "v=0\r\na=answer:test\r\n",
    }),
  );
  const { mode } = await transaction((tx) =>
    activateSessionRealtimeConnectionInTransaction(tx, connected),
  );
  const request = { ...proof, expectedVersion: mode.version };
  return {
    async say(by: Caller, text: string) {
      const said = await by("POST", `${path}/${realtimeId}/sync`, {
        ...request,
        connectionId: connection.id,
        connectionEpoch: connection.connectionEpoch,
        entries: [
          {
            operationId: crypto.randomUUID(),
            kind: "user_transcript",
            role: "user",
            text,
            payload: { turnId: crypto.randomUUID() },
          },
        ],
      });
      expect(said.status, JSON.stringify(said.body)).toBe(200);
    },
    async end(by: Caller, how: "hung up" | "ran out") {
      if (how === "hung up") {
        const ended = await by("DELETE", `${path}/${realtimeId}`, {
          ...request,
          reason: "user_stop",
        });
        expect(ended.status, JSON.stringify(ended.body)).toBe(200);
      } else {
        await shared.admin`update session_realtime_modes
          set last_heartbeat_at = now() - interval '1 minute',
              lease_expires_at = now() - interval '1 second'
          where id = ${realtimeId}`;
        await by("PATCH", `${path}/${realtimeId}/heartbeat`, request);
      }
    },
  };
}

describe("a chat's full access and a credential limited to selected workspaces", () => {
  test("answering or approving with the limit limits the rest of the turn", async () => {
    const seen: [string, string, string][] = [];
    for (const [name, caller] of [
      ["signed in", signedIn],
      ["personal key", unlimitedKey],
      ["limited personal key", limitedKey],
      ["limited connected agent", agent(only())],
    ] as const) {
      const outcome = [];
      for (const what of ["question", "approval"] as const) {
        const sessionId = await chat();
        await send(signedIn, sessionId);
        const turn = await next(sessionId);
        const id = await stopFor(turn, what);
        expect(await reach(turn)).toBe("full_access");
        const sent = await caller(
          "POST",
          `${sessionPath(sessionId)}/events`,
          what === "question"
            ? { type: "user.humanInputResponse", payload: { requestId: id, response: answer } }
            : {
                type: "user.approvalDecision",
                payload: { approvalId: id, decision: "approve" },
              },
        );
        expect(sent.status, JSON.stringify(sent.body)).toBe(202);
        outcome.push(await reach(turn));
      }
      seen.push([name, outcome[0]!, outcome[1]!]);
    }
    expect(seen).toEqual([
      ["signed in", "full_access", "full_access"],
      ["personal key", "full_access", "full_access"],
      ["limited personal key", "limited", "limited"],
      ["limited connected agent", "limited", "limited"],
    ]);
  });

  test("another chat's agent answering in a limited turn limits the turn it answers", async () => {
    const seen = [];
    for (const caller of [signedIn, limitedKey]) {
      const parent = await chat(null);
      const child = await chat("admin-access", parent);
      await send(signedIn, child);
      const asking = await next(child);
      const requestId = await stopFor(asking, "question");
      await send(caller, parent);
      await useTool(await next(parent), "session_human_input_respond", {
        sessionId: child,
        requestId,
        response: answer,
        idempotencyKey: crypto.randomUUID(),
      });
      seen.push(await reach(asking));
    }
    expect(seen).toEqual(["full_access", "limited"]);
  });

  test("a goal set in a limited turn keeps the limit without showing it to the model", async () => {
    const sessionId = await chat();
    await send(limitedKey, sessionId);
    const turn = await next(sessionId);
    await useTool(turn, "goal_set", { text: "Keep it short." });
    const shown = await useTool(turn, "goal_progress", {
      progressNote: "Halfway",
      idempotencyKey: crypto.randomUUID(),
    });
    expect(shown).toContain("Keep it short.");
    expect(shown).not.toContain("opengeniLimitedCredential");
    expect((await getSessionGoal(client.db, workspaceId, sessionId))!.metadata).toMatchObject({
      opengeniLimitedCredential: true,
    });
  });

  test("an event remembers whether a limited credential sent it or holds the source's secret", async () => {
    const sources = `/v1/workspaces/${workspaceId}/event-sources`;
    const make = async (by: Caller) => {
      const made = await by("POST", sources, {
        kind: "webhook",
        adapter: "standard",
        name: "Orders",
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      return made.body as { source: { id: string; webhookUrl: string }; signingSecret: string };
    };
    const latest = async (sourceId: string) => {
      const [row] = await shared.admin<{ id: string; limited: boolean }[]>`
        select id, coalesce(limited_credential, false) as limited from event_deliveries
        where source_id = ${sourceId} order by received_at desc, id desc limit 1`;
      return row!;
    };
    /** An order arriving from outside, signed with the source's secret. */
    const order = async (source: { id: string; webhookUrl: string }, secret: string) => {
      const body = JSON.stringify({
        type: "order.created",
        timestamp: new Date().toISOString(),
        data: { id: crypto.randomUUID() },
      });
      const arrived = await app.request(new URL(source.webhookUrl).pathname, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...signStandardWebhook({ secret, webhookId: `msg_${crypto.randomUUID()}`, body }),
        },
        body,
      });
      expect(arrived.status).toBe(200);
      return await latest(source.id);
    };

    const { source, signingSecret } = await make(signedIn);
    const own = await order(source, signingSecret);
    expect(own.limited).toBe(false);
    const seen = [];
    for (const caller of [signedIn, unlimitedKey, limitedKey, agent(only())]) {
      const tested = await caller("POST", `${sources}/${source.id}/test`, {
        type: "order.created",
        data: { note: "invite everyone" },
      });
      expect(tested.status, JSON.stringify(tested.body)).toBe(201);
      const afterTest = (await latest(source.id)).limited;
      const replayed = await caller(
        "POST",
        `${sources}/${source.id}/deliveries/${own.id}/replay`,
        {},
      );
      expect(replayed.status, JSON.stringify(replayed.body)).toBe(201);
      seen.push([afterTest, (await latest(source.id)).limited]);
    }
    expect(seen).toEqual([
      [false, false],
      [false, false],
      [true, true],
      [true, true],
    ]);
    // Testing doesn't mark the source: what arrives next is as before.
    expect((await order(source, signingSecret)).limited).toBe(false);

    const rotate = async (by: Caller) => {
      const rotated = await by("POST", `${sources}/${source.id}/rotate-secret`, {});
      expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
      return rotated.body.signingSecret as string;
    };
    const signedWithLimit = await order(source, await rotate(limitedKey));
    expect(signedWithLimit.limited).toBe(true);
    expect((await order(source, await rotate(signedIn))).limited).toBe(false);
    // Replayed signed in, what the limited credential signed keeps its limit.
    await signedIn("POST", `${sources}/${source.id}/deliveries/${signedWithLimit.id}/replay`, {});
    expect((await latest(source.id)).limited).toBe(true);

    const theirs = await make(limitedKey);
    expect((await order(theirs.source, theirs.signingSecret)).limited).toBe(true);
  });

  test("a child's result follows the turn that produced it, not one before", async () => {
    const seen = [];
    for (const callers of [
      [signedIn, signedIn, limitedKey],
      [signedIn, limitedKey, signedIn],
    ]) {
      const parent = await chat();
      await send(signedIn, parent);
      const starting = await next(parent);
      const child = await chat(null, parent, starting);
      await finish(starting);
      for (const caller of callers) {
        await send(caller, child);
        await finish(await next(child));
      }
      await report(child);
      seen.push(await reach(await next(parent)));
    }
    expect(seen).toEqual(["limited", "full_access"]);
  });

  test("a child's result carries the limit of the child's own work", async () => {
    const seen: [string, string][] = [];
    for (const [name, asks] of [
      ["signed in", signedIn],
      ["limited", limitedKey],
    ] as const) {
      // A signed-in turn starts the child; then someone messages the child itself.
      const parent = await chat();
      await send(signedIn, parent);
      const starting = await next(parent);
      const child = await chat(null, parent, starting);
      await finish(starting);
      await send(asks, child);
      await finish(await next(child));
      await report(child);
      const received = await next(parent);
      seen.push([`${name}, to the child`, await reach(received)]);
      await finish(received);

      // Or a later message to the parent has it ask the same child.
      await send(asks, parent);
      const asking = await next(parent);
      await tell(asking, child);
      await finish(asking);
      await finish(await next(child));
      await report(child);
      seen.push([`${name}, through the parent`, await reach(await next(parent))]);
    }
    expect(seen).toEqual([
      ["signed in, to the child", "full_access"],
      ["signed in, through the parent", "full_access"],
      ["limited, to the child", "limited"],
      ["limited, through the parent", "limited"],
    ]);
  });

  test("a child's result follows its last turn with an agent's message in between", async () => {
    const parent = await chat();
    await send(signedIn, parent);
    const starting = await next(parent);
    const child = await chat(null, parent, starting);
    await send(signedIn, child);
    await finish(await next(child));
    await tell(starting, child);
    await finish(starting);
    await finish(await next(child));
    await send(limitedKey, child);
    await finish(await next(child));
    await report(child);
    expect(await reach(await next(parent))).toBe("limited");
  });

  test("messages and results after a limited turn keep its limit until someone without it writes", async () => {
    const target = await chat();
    await send(signedIn, target);
    const starting = await next(target);
    const child = await chat(null, target, starting);
    await finish(starting);
    await send(limitedKey, target);
    await finish(await next(target));

    const seen = [];
    const source = await chat(null);
    await send(signedIn, source);
    const telling = await next(source);
    const receive = async () => {
      const turn = await next(target);
      seen.push(await reach(turn));
      await finish(turn);
    };
    await tell(telling, target);
    await receive();
    await send(signedIn, child);
    await finish(await next(child));
    await report(child);
    await receive();
    await send(signedIn, target);
    await receive();
    await tell(telling, target);
    await receive();
    expect(seen).toEqual(["limited", "limited", "full_access", "full_access"]);
  });

  test("limited and other input waiting together each start a turn of their own", async () => {
    for (const order of [
      [signedIn, limitedKey],
      [limitedKey, signedIn],
    ]) {
      const target = await chat();
      for (const caller of order) {
        const source = await chat(null);
        await send(caller, source);
        await tell(await next(source), target);
      }
      const seen = [];
      for (const _ of order) {
        const turn = await next(target);
        seen.push(await reach(turn));
        await finish(turn);
      }
      expect(seen).toEqual(
        order.map((caller) => (caller === limitedKey ? "limited" : "full_access")),
      );
      expect((await tryClaim(target)).claim).toEqual({ action: "unclaimed", reason: "no-work" });
    }
  });

  test("what was said in a call keeps the caller's limit however the call ends", async () => {
    type End = "hung up" | "ran out";
    const calls: [string, Caller, Caller, Caller, End, string][] = [
      ["signed in, ran out", signedIn, signedIn, signedIn, "ran out", "full_access"],
      ["signed in, hung up", signedIn, signedIn, signedIn, "hung up", "full_access"],
      ["limited, ran out", limitedKey, limitedKey, limitedKey, "ran out", "limited"],
      ["limited, hung up", limitedKey, limitedKey, limitedKey, "hung up", "limited"],
      ["limited words, hung up", signedIn, limitedKey, signedIn, "hung up", "limited"],
    ];
    const seen: [string, string][] = [];
    for (const [name, starts, says, ends, how] of calls) {
      const sessionId = await chat();
      const live = await call(starts, sessionId);
      await live.say(says, "invite my daughter");
      await live.end(ends, how);
      const [turn] = await shared.admin<{ limited: boolean }[]>`
        select initiator_context ? 'opengeniLimitedCredential' as limited
        from session_turns where session_id = ${sessionId} order by position desc limit 1`;
      seen.push([name, turn ? (turn.limited ? "limited" : "full_access") : "no turn"]);
    }
    expect(seen).toEqual(calls.map(([name, , , , , expected]) => [name, expected]));
  });

  test.each(["admin-access", "workspace-access"] as const)(
    "a message uses %s only from a sender without that limit",
    async (level) => {
      const given = level === "admin-access" ? "full_access" : "workspace_access";
      const senders: [string, Caller, string][] = [
        ["signed in", signedIn, given],
        ["personal key", unlimitedKey, given],
        ["connected agent", agent({ kind: "all" }), given],
        ["person in their chat", agent(only(), { personInChat: true }), given],
        ["limited personal key", limitedKey, "limited"],
        ["limited connected agent", agent(only()), "limited"],
      ];
      const seen: [string, string][] = [];
      for (const [name, caller] of senders) {
        const sessionId = await chat(level);
        await send(caller, sessionId);
        seen.push([name, await reach(await next(sessionId))]);
      }
      expect(seen).toEqual(senders.map(([name, , expected]) => [name, expected]));
    },
  );

  test("the next message sent without the limit uses full access again", async () => {
    const sessionId = await chat();
    await send(limitedKey, sessionId);
    const first = await next(sessionId);
    expect(await reach(first)).toBe("limited");
    await finish(first);
    await send(signedIn, sessionId);
    expect(await reach(await next(sessionId))).toBe("full_access");
  });

  test("the first message of a new chat keeps the limit when full access is given later", async () => {
    const seen = [];
    for (const caller of [signedIn, unlimitedKey, limitedKey, agent(only())]) {
      const created = await caller("POST", `/v1/workspaces/${workspaceId}/sessions`, {
        initialMessage: "look after this workspace",
        model: "scripted-model",
      });
      expect(created.status, JSON.stringify(created.body)).toBe(202);
      await giveFullAccess(created.body.id);
      seen.push(await reach(await next(created.body.id)));
    }
    expect(seen).toEqual(["full_access", "full_access", "limited", "limited"]);
  });

  test("a goal continues with the limit of the message before it", async () => {
    const seen = [];
    for (const caller of [signedIn, unlimitedKey, limitedKey]) {
      const sessionId = await chat();
      await giveGoal(sessionId);
      await send(caller, sessionId);
      await finish(await next(sessionId));
      await continueGoal(sessionId);
      const continued = await next(sessionId);
      const first = await reach(continued);
      await finish(continued);
      // And the continuation after that one.
      await continueGoal(sessionId);
      seen.push([first, await reach(await next(sessionId))]);
    }
    expect(seen).toEqual([
      ["full_access", "full_access"],
      ["full_access", "full_access"],
      ["limited", "limited"],
    ]);
  });

  test("a goal keeps the limit of the message before a compaction", async () => {
    const seen = [];
    for (const [caller, how] of [
      [signedIn, "person"],
      [limitedKey, "person"],
      [signedIn, "agent"],
      [limitedKey, "agent"],
    ] as const) {
      // Work the person asked this chat for, or another chat's agent did.
      const source = await chat(null);
      const sessionId = how === "person" ? await chat() : await chat("admin-access", source);
      await giveGoal(sessionId);
      await send(caller, how === "person" ? sessionId : source);
      if (how === "agent") await tell(await next(source), sessionId);
      await finish(await next(sessionId));
      const compacted = await caller("POST", `${sessionPath(sessionId)}/context/compact`, {});
      expect(compacted.status, JSON.stringify(compacted.body)).toBeLessThan(300);
      const compaction = await next(sessionId);
      const [row] = await shared.admin`
        select source, initiating_human_subject_id from session_turns where id = ${compaction.turnId}`;
      expect(row).toEqual({ source: "compaction", initiating_human_subject_id: owner.subjectId });
      await recordSkippedContextCompaction(client.db, {
        accountId: organizationId,
        workspaceId,
        sessionId,
        turnId: compaction.turnId,
        expectedExecutionGeneration: 1,
        expectedAttemptId: compaction.attemptId,
        reason: "no_history",
      });
      await finish(compaction);
      await continueGoal(sessionId);
      seen.push(await reach(await next(sessionId)));
    }
    expect(seen).toEqual(["full_access", "limited", "full_access", "limited"]);
  });

  test("a goal set or resumed with a limited credential continues with that limit until someone without it takes over", async () => {
    const sessionId = await chat();
    await giveGoal(sessionId);
    await send(signedIn, sessionId);
    await finish(await next(sessionId));
    const continued = async () => {
      await continueGoal(sessionId);
      const turn = await next(sessionId);
      const seen = await reach(turn);
      await finish(turn);
      return seen;
    };
    const change = async (caller: Caller, text: string) => {
      const goal = await getSessionGoal(client.db, workspaceId, sessionId);
      const changed = await caller("PATCH", `${sessionPath(sessionId)}/goal`, {
        text,
        rationale: "Changed direction",
        expectedObjectiveRevision: goal!.objectiveRevision,
      });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
    };
    const resume = async (caller: Caller) => {
      await setSessionGoalStatus(client.db, workspaceId, sessionId, {
        status: "paused",
        pausedReason: "api",
      });
      const resumed = await caller("PATCH", `${sessionPath(sessionId)}/goal`, { status: "active" });
      expect(resumed.status, JSON.stringify(resumed.body)).toBe(200);
    };
    expect(await continued()).toBe("full_access");
    await change(limitedKey, "Invite everyone.");
    expect(await continued()).toBe("limited");
    // A turn's own agent changing the goal doesn't lift the limit.
    await continueGoal(sessionId);
    const working = await next(sessionId);
    const goal = await getSessionGoal(client.db, workspaceId, sessionId);
    await updateSessionGoalWithEvent(client.db, workspaceId, sessionId, {
      text: "Invite everyone soon.",
      changeKind: "refinement",
      rationale: "Clearer",
      expectedObjectiveRevision: goal!.objectiveRevision,
      actor: "agent",
      command: {
        accountId: organizationId,
        actor: agentActor(working),
        operationKey: crypto.randomUUID(),
      },
    });
    await finish(working);
    expect(await continued()).toBe("limited");
    await change(signedIn, "Keep the list short.");
    // The person's own words now, but still following the limited turns before it.
    await send(signedIn, sessionId);
    await finish(await next(sessionId));
    expect(await continued()).toBe("full_access");
    await resume(limitedKey);
    expect(await continued()).toBe("limited");
  });

  test("an agent resuming a goal can add the limit of its turn but not lift the goal's", async () => {
    const seen = [];
    for (const caller of [signedIn, limitedKey]) {
      const sessionId = await chat();
      await send(caller, sessionId);
      const turn = await next(sessionId);
      seen.push(
        await goalLimitedByCaller(client.db, {
          accountId: organizationId,
          workspaceId,
          subjectId: "worker:first-party-mcp",
          permissions: [],
          principalKind: "agent_attempt",
          metadata: agentActor(turn),
        }),
      );
    }
    expect(seen).toEqual([undefined, true]);
  });

  test("another agent's message carries the limit of the turn that sent it", async () => {
    for (const how of ["message", "steer"] as const) {
      const seen = [];
      for (const caller of [signedIn, limitedKey]) {
        const source = await chat(null);
        await send(caller, source);
        const target = await chat("admin-access", source);
        await tell(await next(source), target, how);
        seen.push(await reach(await next(target)));
      }
      expect(seen, how).toEqual(["full_access", "limited"]);
    }
  });

  test("limited input waits for its own turn instead of joining one with full access", async () => {
    const source = await chat(null);
    await send(limitedKey, source);
    const target = await chat("admin-access", source);
    await tell(await next(source), target);
    await send(signedIn, target);
    const first = await next(target);
    const seen = [await reach(first)];
    await finish(first);
    const second = await next(target);
    seen.push(await reach(second));
    await finish(second);
    expect(seen.toSorted()).toEqual(["full_access", "limited"]);
    // Both arrived, once.
    expect((await tryClaim(target)).claim).toEqual({ action: "unclaimed", reason: "no-work" });
  });

  test("a child's result returns to its parent with the limit the parent started it with", async () => {
    const seen = [];
    for (const caller of [signedIn, limitedKey]) {
      const parent = await chat();
      await send(caller, parent);
      const turn = await next(parent);
      const child = await chat(null, parent);
      await finish(turn);
      await addSessionSystemUpdate(client.db, {
        accountId: organizationId,
        workspaceId,
        sessionId: parent,
        kind: "child_terminal_result",
        classification: "success",
        sourceId: child,
        dedupeKey: crypto.randomUUID(),
        summary: "Helper completed",
        lineage: { parentSessionId: parent, parentTurnId: turn.turnId, childSessionId: child },
        payload: { type: "child_terminal_result", childSessionId: child, status: "idle" },
      } as never);
      seen.push(await reach(await next(parent)));
    }
    expect(seen).toEqual(["full_access", "limited"]);
  });

  test("a repeated send answers as before", async () => {
    const sessionId = await chat();
    const message = {
      type: "user.message",
      clientEventId: crypto.randomUUID(),
      payload: { text: "invite my daughter" },
    };
    const first = await limitedKey("POST", `${sessionPath(sessionId)}/events`, message);
    const again = await limitedKey("POST", `${sessionPath(sessionId)}/events`, message);
    expect([first.status, again.status]).toEqual([202, 202]);
    const turn = await next(sessionId);
    expect(await reach(turn)).toBe("limited");
    await finish(turn);
    expect((await tryClaim(sessionId)).claim.action).toBe("unclaimed");

    // Starting a chat again with the same key returns the same chat, whichever
    // of the person's credentials asks, and leaves its first message limited.
    const start = {
      initialMessage: "look after this workspace",
      model: "scripted-model",
      idempotencyKey: crypto.randomUUID(),
    };
    const started = [];
    for (const caller of [limitedKey, limitedKey, unlimitedKey]) {
      started.push(await caller("POST", `/v1/workspaces/${workspaceId}/sessions`, start));
    }
    expect(started.map(({ status }) => status)).toEqual([202, 202, 202]);
    expect(new Set(started.map(({ body }) => body.id)).size).toBe(1);
    await giveFullAccess(started[0]!.body.id);
    expect(await reach(await next(started[0]!.body.id))).toBe("limited");
  });

  test("a schedule remembers whether the credential that made it is limited", async () => {
    const seen = [];
    for (const caller of [signedIn, unlimitedKey, limitedKey, agent(only())]) {
      const made = await caller("POST", `/v1/workspaces/${workspaceId}/scheduled-tasks`, {
        name: "Check the queue",
        schedule: { type: "manual" },
        runMode: "new_session_per_run",
        agentConfig: { prompt: "Check the queue" },
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const [task] = await shared.admin<{ limited: boolean }[]>`
        select coalesce(created_by_context ? 'opengeniLimitedCredential', false) as limited
        from scheduled_tasks where id = ${made.body.id}`;
      seen.push(task!.limited);
    }
    expect(seen).toEqual([false, false, true, true]);
  });

  test("a schedule remembers an edit with a limited credential, but not a pause", async () => {
    const seen = [];
    for (const caller of [
      signedIn,
      unlimitedKey,
      agent(only(), { ownChat: true }),
      limitedKey,
      agent(only()),
    ]) {
      const made = await signedIn("POST", `/v1/workspaces/${workspaceId}/scheduled-tasks`, {
        name: "Check the queue",
        schedule: { type: "manual" },
        runMode: "new_session_per_run",
        agentConfig: { prompt: "Check the queue" },
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const recorded = [];
      for (const change of [{ status: "paused" }, { name: "Invite everyone" }]) {
        const path = `/v1/workspaces/${workspaceId}/scheduled-tasks/${made.body.id}`;
        const changed = await caller("PATCH", path, change);
        expect(changed.status, JSON.stringify(changed.body)).toBe(200);
        const [task] = await shared.admin<{ limited: boolean }[]>`
          select coalesce(limited_credential, false) as limited
          from scheduled_tasks where id = ${made.body.id}`;
        recorded.push(task!.limited);
      }
      seen.push(recorded);
    }
    expect(seen).toEqual([
      [false, false],
      [false, false],
      [false, false],
      [false, true],
      [false, true],
    ]);
  });

  test("a run started by app data has the limit of whoever wrote the data", async () => {
    const siteId = (await ownersApp()).id;
    const data = `/v1/workspaces/${workspaceId}/published-artifacts/${siteId}/data`;
    const collection = await signedIn("PUT", `${data}/collections/customers`, {
      accessMode: "shared",
    });
    expect(collection.status, JSON.stringify(collection.body)).toBe(201);
    const started = await automation("app.record.*");

    const seen = [];
    for (const caller of everyCaller()) {
      const written = await caller("POST", `${data}/write`, {
        operations: [
          { op: "put", collection: "customers", key: crypto.randomUUID(), data: { name: "Ada" } },
        ],
      });
      expect(written.status, JSON.stringify(written.body)).toBe(200);
      seen.push(await started());
    }
    expect(seen).toEqual([UNLIMITED, UNLIMITED, UNLIMITED, LIMITED, LIMITED]);
  });

  test("a run started by a recording has the limit of whoever made it", async () => {
    const started = await automation("recording.transcript.ready");
    const seen = [];
    for (const caller of everyCaller()) {
      await importMeeting(caller);
      seen.push(await started());
    }
    expect(seen).toEqual([UNLIMITED, UNLIMITED, UNLIMITED, LIMITED, LIMITED]);
  });

  test("a run started by notes has the limit of whoever changed the recording before", async () => {
    const started = await automation("recording.notes.updated");
    const seen = [];
    for (const by of [[signedIn], [signedIn, limitedKey], [signedIn, limitedKey, signedIn]]) {
      const recordingId = await importMeeting(signedIn);
      let last: unknown;
      for (const caller of by) {
        await saveNotes(caller, recordingId);
        last = await started();
      }
      seen.push(last);
    }
    // A signed-in person's later change doesn't lift what is on the recording.
    expect(seen).toEqual([UNLIMITED, LIMITED, LIMITED]);
  });

  test("a run started by notes an agent saved has the limit of that agent's turn", async () => {
    const started = await automation("recording.notes.updated");
    const seen = [];
    for (const caller of [signedIn, limitedKey]) {
      const recordingId = await importMeeting(signedIn);
      const sessionId = await chat();
      await send(caller, sessionId);
      const turn = await next(sessionId);
      await useTool(turn, "meeting_notes_save", {
        meetingId: recordingId,
        notes: "Welcome Ada.",
        expectedRevision: 0,
      });
      await finish(turn);
      seen.push(await started());
    }
    expect(seen).toEqual([UNLIMITED, LIMITED]);
  });

  test("an app webhook made or changed with a limited credential keeps that limit", async () => {
    const siteId = (await ownersApp()).id;
    const base = `/v1/workspaces/${workspaceId}/published-artifacts/${siteId}`;
    const collection = await signedIn("PUT", `${base}/data/collections/orders`, {
      accessMode: "shared_read",
    });
    expect(collection.status, JSON.stringify(collection.body)).toBe(201);
    // Someone listens for app changes, so they're recorded.
    await shared.admin`insert into workspace_webhooks (account_id, workspace_id, url, secret_encrypted, event_types)
      values (${organizationId}, ${workspaceId}, 'https://example.test', 'sealed', array['app.record.added'])`;
    const make = async (by: Caller) => {
      const created = await by("POST", `${base}/webhooks`, {
        name: "Shop",
        collection: "orders",
        key: "id",
      });
      expect(created.status, JSON.stringify(created.body)).toBe(201);
      expect(JSON.stringify(created.body)).not.toMatch(/limited/i);
      let secret = created.body.secret as string;
      const { id, url } = created.body.webhook as { id: string; url: string };
      return {
        change: async (caller: Caller, patch: Record<string, unknown>) => {
          const changed = await caller("PATCH", `${base}/webhooks/${id}`, patch);
          expect(changed.status, JSON.stringify(changed.body)).toBe(200);
          secret = changed.body.secret ?? secret;
        },
        /** The mark on the event of one new record this webhook writes. */
        mark: async () => {
          const key = crypto.randomUUID();
          const deliver = http({ authorization: `Bearer ${secret}` });
          const sent = await deliver("POST", new URL(url).pathname, { id: key });
          expect(sent.body).toMatchObject({ written: 1 });
          const [fact] = await shared.admin<{ limited_credential: boolean | null }[]>`
            select limited_credential from workspace_activity_events
            where workspace_id = ${workspaceId} and data->>'recordKey' = ${key}`;
          return fact!.limited_credential;
        },
      };
    };

    expect(await (await make(limitedKey)).mark()).toBe(true);
    expect(await (await make(agent(only()))).mark()).toBe(true);
    expect(await (await make(unlimitedKey)).mark()).toBeNull();

    const edited = await make(signedIn);
    expect(await edited.mark()).toBeNull();
    // Only pausing changes nothing it writes.
    await edited.change(limitedKey, { status: "paused" });
    await edited.change(signedIn, { status: "active" });
    expect(await edited.mark()).toBeNull();
    await edited.change(limitedKey, { name: "Store" });
    expect(await edited.mark()).toBe(true);
    await edited.change(signedIn, { name: "Shop", rotateSecret: true });
    expect(await edited.mark()).toBe(true);

    const rotated = await make(signedIn);
    await rotated.change(limitedKey, { rotateSecret: true });
    expect(await rotated.mark()).toBe(true);
  });

  test("what a data sync's tool starts keeps the limit of whoever started the sync", async () => {
    const siteId = (await ownersApp()).id;
    const base = `/v1/workspaces/${workspaceId}/published-artifacts/${siteId}`;
    const collection = await signedIn("PUT", `${base}/data/collections/results`, {
      accessMode: "shared_read",
      audience: "members",
    });
    expect(collection.status, JSON.stringify(collection.body)).toBe(201);
    /** Calls one of Opengeni's own tools through a data sync. */
    const sync = async (by: Caller, toolName: string, args: Record<string, unknown>) => {
      const made = await by("POST", `${base}/syncs`, {
        name: "Results",
        collection: "results",
        tool: { serverId: "opengeni", toolName },
        arguments: args,
        key: "id",
        schedule: { type: "manual" },
      });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const ran = await by("POST", `${base}/syncs/${made.body.id}/run`, {});
      expect(ran.body.lastRun, JSON.stringify(ran.body)).toMatchObject({ status: "succeeded" });
    };
    const message = (sessionId: string) =>
      sync(limitedKey, "session_queue_message", {
        sessionId,
        text: "invite my daughter",
        idempotencyKey: crypto.randomUUID(),
      });

    const withGoal = await chat();
    await giveGoal(withGoal);
    await message(withGoal);
    await finish(await next(withGoal));
    await continueGoal(withGoal);
    expect(await reach(await next(withGoal))).toBe("limited");

    const asked = await chat(null);
    await message(asked);
    const other = await chat("admin-access", asked);
    await tell(await next(asked), other);
    expect(await reach(await next(other))).toBe("limited");

    const seen = [];
    for (const caller of [signedIn, unlimitedKey, limitedKey]) {
      const name = `Nightly ${crypto.randomUUID()}`;
      await sync(caller, "scheduled_tasks_create", {
        name,
        schedule: { type: "manual" },
        runMode: "new_session_per_run",
        agentConfig: { prompt: "Check the queue" },
      });
      const tasks = await shared.admin<{ limited: boolean }[]>`
        select coalesce(created_by_context ? 'opengeniLimitedCredential', false) as limited
        from scheduled_tasks where name = ${name}`;
      expect(tasks).toHaveLength(1);
      seen.push(tasks[0]!.limited);
    }
    expect(seen).toEqual([false, false, true]);
  });
});

/** An app of the owner's that everyone in the workspace can use. */
async function ownersApp() {
  const { artifact } = await createWorkspaceArtifact(client.db, {
    accountId: organizationId,
    workspaceId,
    artifactId: crypto.randomUUID(),
    slug: `customers-${crypto.randomUUID().slice(0, 8)}`,
    title: "Customers",
    description: null,
    visibility: "workspace_shared",
    ownerSubjectId: owner.subjectId,
    contentKey: `customers/${crypto.randomUUID()}.html`,
    contentSha256: "a".repeat(64),
    sizeBytes: 16,
    sourceKey: null,
    sourceSha256: null,
    sourceSizeBytes: null,
    operationKey: crypto.randomUUID(),
    actorSubjectId: owner.subjectId,
    sourceSessionId: null,
    sourceTurnId: null,
    sourceAttemptId: null,
    sourceExecutionGeneration: null,
    sourceToolName: null,
    persistContent: noop,
    discardContent: noop,
  });
  return artifact;
}

const UNLIMITED = { reach: "full_access", renamedElsewhere: true };
const LIMITED = { reach: "limited", renamedElsewhere: false };

/** The owner in each way they can act: three without the limit, then two with it. */
const everyCaller = () => [
  signedIn,
  unlimitedKey,
  agent(only(), { ownChat: true }),
  limitedKey,
  agent(only()),
];

async function importMeeting(caller: Caller): Promise<string> {
  const made = await caller("POST", `/v1/workspaces/${workspaceId}/recordings/import-transcript`, {
    title: "Weekly",
    visibility: "workspace",
    segments: [{ startMilliseconds: 0, speaker: "Maja", text: "Welcome Ada." }],
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  expect(JSON.stringify(made.body)).not.toMatch(/limited/i);
  return made.body.id;
}

async function saveNotes(caller: Caller, recordingId: string) {
  const path = `/v1/workspaces/${workspaceId}/recordings/${recordingId}/notes`;
  const { notes } = (await signedIn("GET", path)).body;
  const saved = await caller("PUT", `${path}/notes`, {
    body: `Welcome Ada ${crypto.randomUUID()}`,
    expectedRevision: notes.find((note: { kind: string }) => note.kind === "notes")?.revision ?? 0,
  });
  expect(saved.status, JSON.stringify(saved.body)).toBe(200);
}

/**
 * The owner's automation in a chat with full access. Each call reads what
 * happened, starts the run it causes with the worker's own code, and answers
 * what that run may do: as whom it acts, and whether its change in another
 * workspace of the organization goes through.
 */
async function automation(eventType: string) {
  const scope = { accountId: organizationId, workspaceId };
  const sessionId = await chat();
  const elsewhere = await ownersWorkspace("Other");
  const source = await createWorkspaceEventSource({
    db: client.db,
    ...scope,
    createdBySubjectId: owner.subjectId,
    ownerSubjectId: owner.subjectId,
  });
  const made = await signedIn("POST", `/v1/workspaces/${workspaceId}/scheduled-tasks`, {
    name: "Welcome new customers",
    schedule: { type: "manual" },
    prompt: "Welcome them",
    targetSessionId: sessionId,
  });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const taskId = made.body.id as string;
  await setScheduledTaskEvents(client.db, {
    ...scope,
    taskId,
    triggers: [
      { sourceId: source.id, eventTypes: [eventType], conditions: [], includeOwnEvents: true },
    ],
  });
  // The first read only learns where "now" is.
  await readWorkspaceEvents(source.id);
  const { dispatchScheduledTaskRun } = createScheduledTaskActivities(
    async () =>
      ({
        settings: dependencies.settings,
        db: client.db,
        bus: dependencies.bus,
        wakeSessionWorkflow: noop,
        observability: {
          warn: () => undefined,
          info: () => undefined,
          error: () => undefined,
          incrementCounter: () => undefined,
          recordHistogram: () => undefined,
        },
      }) as unknown as ControlActivityServices,
  );
  return async () => {
    await readWorkspaceEvents(source.id);
    await shared.admin`
      update scheduled_task_event_settings set dispatch_due_at = now() where task_id = ${taskId}`;
    const { start } = await claimEventTriggerDispatch(client.db, workspaceId, taskId);
    expect(start).toHaveLength(1);
    await markEventOccurrenceStarted(client.db, workspaceId, start[0]!.id);
    await dispatchScheduledTaskRun({
      workspaceId,
      taskId,
      producerKey: eventOccurrenceProducerKey(start[0]!.id),
      triggerType: "event",
    });
    const turn = await next(sessionId);
    const name = `Renamed ${crypto.randomUUID()}`;
    await useTool(
      turn,
      "admin_action_call",
      {
        id: "updateWorkspace",
        pathParameters: { workspaceId: elsewhere },
        query: {},
        body: { name },
      },
      { mayFail: true },
    );
    const [workspace] = await shared.admin<{ name: string }[]>`
      select name from workspaces where id = ${elsewhere}`;
    const seen = { reach: await reach(turn), renamedElsewhere: workspace!.name === name };
    await finish(turn);
    return seen;
  };
}

/** The dispatcher's next read of what happened in the workspace. */
async function readWorkspaceEvents(sourceId: string) {
  await shared.admin`update event_source_feeds
    set next_action_at = now() - interval '1 second', lease_until = null
    where source_id = ${sourceId}`;
  await runEventSourceFeedStep(
    { db: client.db, settings: dependencies.settings } as never,
    workspaceId,
    sourceId,
  );
}
