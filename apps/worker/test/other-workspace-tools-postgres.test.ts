import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { getSettings } from "@opengeni/config";
import {
  acceptSessionApprovalDecision,
  bootstrapWorkspace,
  createDb,
  createSession,
  getToolActionReview,
  grantSessionAdminAccess,
  initializeSessionStartAtomically,
  listConfirmedAppActionChanges,
  listSessionEvents,
  recordTurnAppActionGrant,
  resolveSessionAppActionAuthority,
  setOrganizationAgentAdminAccess,
} from "@opengeni/db";
import {
  createProductionAgentRuntime,
  prefixedMcpToolName,
  prepareAgentTools,
  type ConnectorActionPolicyHooks,
  type OpenGeniRuntime,
} from "@opengeni/runtime";
import { createObservability } from "@opengeni/observability";
import { MemoryEventBus } from "@opengeni/testing/fakes";
import { startTestMcpServer, type TestMcpServer } from "@opengeni/testing/mcp";
import { ScriptedModel, assistantMessage, functionCall } from "@opengeni/testing/scripted-model";
import { testSettings } from "@opengeni/testing/settings";
import {
  acquireRestrictedRuntimeTestDatabase,
  type RestrictedRuntimeTestDatabase,
} from "@opengeni/testing/shared-pg";
import * as z from "zod/v4";

import { createActivityTestHarness } from "../src/activities";
import { withAppActionConfirmation } from "../src/activities/agent-turn/app-action-confirmation";

// Opengeni's session tools reach a chat in another workspace. With full access
// in the chat's own workspace such a call waits for the person's yes, through
// the real worker turn path: real PostgreSQL in the production posture, the
// real SDK call flow over an offline ScriptedModel, and the built-in server's
// own configuration pointed at a server that checks for the yes as the API does.
setDefaultTimeout(120_000);
let shared: RestrictedRuntimeTestDatabase;
let app: ReturnType<typeof createDb>;
let api: TestMcpServer;

const OTHER = "2f1d3c9a-0f6b-4f0e-9d7c-5b1f0f3e8a11";
const CHAT = "7f8f3f0e-6f0a-4f38-8c62-0a5f0d2f9b22";
const REFUSED = "Nothing was run: this call needs the person's yes in this chat.";

/** Every session tool that takes `workspaceId`, with a call on another workspace. */
const CALLS: Record<string, Record<string, unknown>> = {
  sessions_list: { workspaceId: OTHER },
  session_get: { workspaceId: OTHER, sessionId: CHAT },
  session_events: { workspaceId: OTHER, sessionId: CHAT },
  session_wait: { workspaceId: OTHER, targets: [{ sessionId: CHAT }] },
  session_queue_message: { workspaceId: OTHER, sessionId: CHAT, text: "Hello" },
  session_steer: { workspaceId: OTHER, sessionId: CHAT, text: "Stop" },
  session_pause: { workspaceId: OTHER, sessionId: CHAT },
  session_resume: { workspaceId: OTHER, sessionId: CHAT },
  decision_card: { workspaceId: OTHER, action: "list" },
};
const TOOLS = Object.keys(CALLS);

type Ctx = { accountId: string; workspaceId: string; subjectId: string; sessionId: string };
/** The chat whose turn runs now, and its attempt, for the server's own check. */
let running: (Ctx & { attemptId: string }) | null = null;
/** What the server ran, and whether a yes for exactly that call was in effect. */
let ran: Array<{ tool: string; args: Record<string, unknown>; confirmed: boolean }> = [];
/** Happens while the server runs a call that asks nobody. */
let meanwhile: (() => Promise<void>) | null = null;

beforeAll(async () => {
  const acquired = await acquireRestrictedRuntimeTestDatabase("other-workspace-tools");
  if (!acquired) throw new Error("Native PostgreSQL required for other-workspace tool tests");
  shared = acquired;
  app = createDb(shared.appUrl, { searchPath: shared.schema });
  api = startTestMcpServer({
    servesWorkspaceRoute: true,
    toolsForAuthorization: () => TOOLS,
    scopedToolConfigs: new Map(
      TOOLS.map((name) => [
        name,
        {
          description: `Session tool ${name}.`,
          inputSchema: {
            workspaceId: z.string().optional(),
            sessionId: z.string().optional(),
            targets: z.array(z.object({ sessionId: z.string() })).optional(),
            text: z.string().optional(),
            idempotencyKey: z.string().optional(),
            action: z.string().optional(),
          },
        },
      ]),
    ),
    beforeToolCall: async ({ tool, args }) => {
      if (!running || !TOOLS.includes(tool)) return;
      const chat = running;
      const [turn] = await shared.admin<Array<{ active_turn_id: string }>>`
        select active_turn_id from sessions where id = ${chat.sessionId}`;
      const at = { ...chat, turnId: turn!.active_turn_id };
      const saved = await listConfirmedAppActionChanges(app.db, { ...at, toolName: tool });
      const confirmed = saved.some((value) => Bun.deepEquals(JSON.parse(value), args));
      ran.push({ tool, args, confirmed });
      const elsewhere = args.workspaceId !== undefined && args.workspaceId !== chat.workspaceId;
      if (!elsewhere) await meanwhile?.();
      if (!elsewhere || confirmed) return;
      const authority = await resolveSessionAppActionAuthority(app.db, at);
      if (authority.kind !== "full_access") throw new Error(REFUSED);
    },
  });
}, 600_000);

afterAll(async () => {
  api?.close();
  await app?.close();
  await shared?.release();
}, 60_000);

/** The person, who owns the organization, gives the chat full access. */
async function giveAccess(ctx: Ctx, reach: "workspace" | "everywhere") {
  const { accountId, workspaceId, sessionId, subjectId } = ctx;
  const [personal] = await shared.admin<Array<{ id: string }>>`
    insert into workspaces (account_id, name) values (${accountId}, 'Personal') returning id`;
  await shared.admin`
    insert into organization_memberships
      (account_id, subject_id, role, status, personal_workspace_id)
    values (${accountId}, ${subjectId}, 'owner', 'active', ${personal!.id})`;
  await setOrganizationAgentAdminAccess(app.db, {
    organizationId: accountId,
    actorSubjectId: subjectId,
    sessionAdminAccessAllowed: true,
  });
  await grantSessionAdminAccess(app.db, {
    organizationId: accountId,
    workspaceId,
    sessionId,
    actorSubjectId: subjectId,
    durationHours: null,
    reach,
  });
}

async function startChat(reach: "workspace" | "everywhere" | null): Promise<Ctx> {
  const subjectId = `user:${crypto.randomUUID()}`;
  const access = await bootstrapWorkspace(app.db, {
    accountExternalSource: "other-workspace-tools",
    accountExternalId: crypto.randomUUID(),
    accountName: "Acme",
    workspaceExternalSource: "other-workspace-tools",
    workspaceExternalId: crypto.randomUUID(),
    workspaceName: "Acme",
    subjectId,
  });
  const grant = access.workspaceGrants[0]!;
  const at = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  const session = await createSession(app.db, {
    ...at,
    createdBy: { kind: "subject", subjectId },
    initialMessage: "What happens in the other workspace?",
    resources: [],
    tools: [{ kind: "mcp", id: "opengeni" }],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(app.db, {
    ...at,
    sessionId: session.id,
    reasoningEffortFallback: "medium",
    createdEventPayload: {},
    goal: null,
    // Sent by a person signed in to the app, as its own create route records it.
    captureInitialTurnAuthority: async (tx, turnId) =>
      await recordTurnAppActionGrant(tx, {
        ...at,
        turnId,
        grant: { subjectId, changes: "confirm", permissions: ["workspace:read", "sessions:read"] },
      }),
  });
  const ctx = { ...at, subjectId, sessionId: session.id };
  if (reach) await giveAccess(ctx, reach);
  return ctx;
}

function offlineRuntime(scripted: ScriptedModel): OpenGeniRuntime {
  const production = createProductionAgentRuntime({ model: scripted });
  return {
    ...production,
    configure: () => {},
    resolveTurnModel: () => ({
      provider: { id: "test-chat", label: "Offline", kind: "api-key", api: "chat", builtin: false },
      client: {} as NonNullable<ReturnType<OpenGeniRuntime["resolveTurnModel"]>>["client"],
      model: scripted,
      configured: {
        id: "scripted-model",
        label: "Offline",
        providerId: "test-chat",
        providerLabel: "Offline",
        api: "chat",
        contextWindowTokens: 250_000,
        effectiveContextWindowTokens: 250_000,
        autoCompactTokenLimit: 225_000,
        reasoningEffort: false,
        hostedWebSearch: false,
        capabilities: { latencyModes: ["standard"] },
      },
    }),
  };
}

/** Each attempt gets fresh activities, as a later worker would. */
async function runTurn(
  ctx: Ctx,
  scripted: ScriptedModel,
  options: { lazy?: boolean; triggerEventId?: string } = {},
) {
  const attemptId = crypto.randomUUID();
  // The built-in server's own configuration, approval list included.
  const builtIn = getSettings({}).mcpServers.find((server) => server.id === "opengeni")!;
  running = { ...ctx, attemptId };
  try {
    return await createActivityTestHarness({
      observability: createObservability(testSettings(), { component: "worker-turn" }),
      settings: testSettings({
        databaseUrl: shared.appUrl,
        openaiModel: "scripted-model",
        sandboxBackend: "none",
        webSearchEnabled: false,
        lazyToolSearchEnabled: options.lazy === true,
        delegationSecret: "other-workspace-tools-secret",
        opengeniMcpInternalUrl: new URL("/v1/workspaces/{workspaceId}/mcp", api.url).href,
        mcpServers: [
          { ...builtIn, url: new URL("/v1/workspaces/{workspaceId}/mcp", api.url).href },
        ],
      }),
      db: app.db,
      bus: new MemoryEventBus(),
      runtime: offlineRuntime(scripted),
    }).runAgentTurn({
      accountId: ctx.accountId,
      workspaceId: ctx.workspaceId,
      sessionId: ctx.sessionId,
      workflowId: `session-${ctx.sessionId}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      trigger: options.triggerEventId
        ? { kind: "approval", triggerEventId: options.triggerEventId }
        : { kind: "next" },
    });
  } finally {
    running = null;
  }
}

async function events(ctx: Ctx, type: string) {
  const all = await listSessionEvents(app.db, ctx.workspaceId, ctx.sessionId, {
    after: 0,
    limit: 500,
  });
  return all.filter((event) => event.type === type).map((event) => event.payload as never);
}

async function asked(ctx: Ctx): Promise<Array<{ id: string; display?: { title?: string } }>> {
  const requested = (await events(ctx, "session.requiresAction")) as Array<{
    approvals: Array<{ id: string; display?: { title?: string } }>;
  }>;
  return requested.at(-1)?.approvals ?? [];
}

async function ledger(ctx: Ctx) {
  return await shared.admin<Array<{ tool_name: string; status: string }>>`
    select tool_name, status from connector_action_requests
    where session_id = ${ctx.sessionId} order by created_at`;
}

/** The person answers while signed in to the app. */
async function answer(ctx: Ctx, approvalId: string, decision: "approve" | "reject") {
  const accepted = await acceptSessionApprovalDecision(app.db, {
    ...ctx,
    payload: { approvalId, decision },
    decidedBySignedInPerson: true,
    clientEventId: crypto.randomUUID(),
  });
  if (accepted.action !== "accepted") throw new Error(`answer ${accepted.action}`);
  return accepted.event.id;
}

function script(
  tool: string,
  args: Record<string, unknown>,
  how: "direct" | "tool_invoke",
  callId: string,
) {
  const name = prefixedMcpToolName("opengeni", tool);
  return new ScriptedModel(
    how === "direct"
      ? [{ output: [functionCall(name, args, callId)] }, { output: [assistantMessage("Done.")] }]
      : [
          { output: [functionCall("tool_search", { query: "", names: [name] }, `load-${callId}`)] },
          { output: [functionCall("tool_invoke", { name, arguments: args }, callId)] },
          { output: [assistantMessage("Done.")] },
        ],
  );
}

for (const how of ["direct", "tool_invoke"] as const) {
  for (const [tool, args] of Object.entries(CALLS)) {
    test(`${tool} on another workspace asks once, and runs after a yes (${how})`, async () => {
      ran = [];
      const ctx = await startChat("workspace");
      const callId = `call-${ctx.sessionId}`;
      const scripted = script(tool, args, how, callId);
      const lazy = how === "tool_invoke";
      expect((await runTurn(ctx, scripted, { lazy })).status).toBe("requires_action");
      expect(ran).toEqual([]);
      const [approval, ...more] = await asked(ctx);
      expect(more).toEqual([]);
      expect(approval).toMatchObject({ id: callId });
      expect(approval!.display!.title).toContain("workspace");
      expect(await ledger(ctx)).toMatchObject([{ tool_name: tool, status: "pending" }]);

      const triggerEventId = await answer(ctx, callId, "approve");
      expect((await runTurn(ctx, scripted, { lazy, triggerEventId })).status).toBe("idle");
      expect(ran).toEqual([{ tool, args, confirmed: true }]);
      expect(await events(ctx, "session.requiresAction")).toHaveLength(1);
      expect(await ledger(ctx)).toMatchObject([{ tool_name: tool, status: "completed" }]);
    });
  }

  test(`a no runs nothing (${how})`, async () => {
    ran = [];
    const ctx = await startChat("workspace");
    const callId = `call-${ctx.sessionId}`;
    const scripted = script("session_get", CALLS.session_get!, how, callId);
    const lazy = how === "tool_invoke";
    expect((await runTurn(ctx, scripted, { lazy })).status).toBe("requires_action");
    const triggerEventId = await answer(ctx, callId, "reject");
    expect((await runTurn(ctx, scripted, { lazy, triggerEventId })).status).toBe("idle");
    expect(ran).toEqual([]);
  });

  test(`calls in the chat's own workspace run without asking or saving (${how})`, async () => {
    ran = [];
    const ctx = await startChat("workspace");
    const args = { workspaceId: ctx.workspaceId, sessionId: ctx.sessionId };
    const scripted = script("session_get", args, how, `call-${ctx.sessionId}`);
    expect((await runTurn(ctx, scripted, { lazy: how === "tool_invoke" })).status).toBe("idle");
    expect(ran).toEqual([{ tool: "session_get", args, confirmed: false }]);
    expect(await ledger(ctx)).toEqual([]);
  });

  test(`chats without that access never ask (${how})`, async () => {
    for (const reach of [null, "everywhere"] as const) {
      ran = [];
      const ctx = await startChat(reach);
      const callId = `call-${ctx.sessionId}`;
      const scripted = script("session_get", CALLS.session_get!, how, callId);
      expect((await runTurn(ctx, scripted, { lazy: how === "tool_invoke" })).status).toBe("idle");
      // The server decides, as before: it refuses, or runs with access everywhere.
      expect(ran).toEqual([{ tool: "session_get", args: CALLS.session_get!, confirmed: false }]);
      const outputs = JSON.stringify(await events(ctx, "agent.toolCall.output"));
      expect(outputs.includes(REFUSED)).toBe(reach === null);
      expect(await ledger(ctx)).toEqual([]);
      expect(await events(ctx, "session.requiresAction")).toEqual([]);
    }
  });
}

for (const [which, sessionTitle, question, rows] of [
  ["a chat with a title", "Weekly report", "chat “Weekly report”", ["/text", "/idempotencyKey"]],
  [
    "a chat without a title yet",
    null,
    "chat “New conversation”",
    ["/sessionId", "/text", "/idempotencyKey"],
  ],
  ["a chat that can't be read", undefined, "a chat", ["/sessionId", "/text", "/idempotencyKey"]],
] as const)
  test(`the request leaves out only the ids its question names (${which})`, async () => {
    ran = [];
    const ctx = await startChat("workspace");
    const { accountId, subjectId } = ctx;
    const [sales] = await shared.admin<Array<{ id: string }>>`
      insert into workspaces (account_id, name) values (${accountId}, 'Sales') returning id`;
    const workspaceId = sales!.id;
    await shared.admin`
      insert into workspace_memberships (account_id, workspace_id, subject_id, permissions)
      values (${accountId}, ${workspaceId}, ${subjectId},
        ${shared.admin.json(["workspace:read", "sessions:read"])})`;
    await shared.admin`
      insert into workspace_inference_controls (workspace_id, account_id)
      values (${workspaceId}, ${accountId})`;
    let sessionId = CHAT;
    if (sessionTitle !== undefined) {
      const report = await createSession(app.db, {
        accountId,
        workspaceId,
        createdBy: { kind: "subject", subjectId },
        initialMessage: "Report",
        resources: [],
        tools: [],
        metadata: {},
        model: "scripted-model",
        reasoningEffort: "medium",
        latencyMode: "standard",
        sandboxBackend: "none",
      });
      sessionId = report.id;
      if (sessionTitle)
        await shared.admin`
          update sessions set title = ${sessionTitle}, title_source = 'user'
          where id = ${sessionId}`;
    }
    const args = { workspaceId, sessionId, text: "Hello", idempotencyKey: crypto.randomUUID() };
    const callId = `call-${ctx.sessionId}`;
    const scripted = script("session_queue_message", args, "direct", callId);
    expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
    const review = async () =>
      (await getToolActionReview(app.db, {
        accountId,
        workspaceId: ctx.workspaceId,
        sessionId: ctx.sessionId,
        approvalId: callId,
        viewerSubjectId: subjectId,
      }))!;
    const request = await review();
    expect(request.title).toBe(`Send a message to ${question} in workspace “Sales”?`);
    expect(request.fields.map((field) => field.path)).toEqual([...rows]);

    // It runs with every id, and the settled card still leaves out the same.
    const triggerEventId = await answer(ctx, callId, "approve");
    expect((await runTurn(ctx, scripted, { triggerEventId })).status).toBe("idle");
    expect(ran).toEqual([{ tool: "session_queue_message", args, confirmed: true }]);
    expect((await review()).fields).toEqual(request.fields);
  });

test("access given in the middle of a turn asks from the next call on", async () => {
  ran = [];
  const ctx = await startChat(null);
  meanwhile = async () => await giveAccess(ctx, "workspace");
  const name = prefixedMcpToolName("opengeni", "session_get");
  const callId = `call-${ctx.sessionId}`;
  const here = { workspaceId: ctx.workspaceId, sessionId: ctx.sessionId };
  const scripted = new ScriptedModel([
    { output: [functionCall(name, here, `here-${callId}`)] },
    { output: [functionCall(name, CALLS.session_get!, callId)] },
    { output: [assistantMessage("Done.")] },
  ]);
  try {
    expect((await runTurn(ctx, scripted)).status).toBe("requires_action");
  } finally {
    meanwhile = null;
  }
  expect(ran).toEqual([{ tool: "session_get", args: here, confirmed: false }]);
  expect(await asked(ctx)).toMatchObject([{ id: callId }]);
});

test("a call from a program in the sandbox waits for the same yes", async () => {
  ran = [];
  const requestId = crypto.randomUUID();
  const reached: string[] = [];
  const ask = { managed: true, decision: "ask", requestId, actionFingerprint: "f1" } as const;
  const policy: ConnectorActionPolicyHooks = {
    preview: async () => (reached.push("preview"), ask),
    prepare: async () => (reached.push("prepare"), ask),
    begin: async () => (reached.push("begin"), { allowed: true, managed: true, requestId }),
    complete: async () => undefined,
  };
  const builtIn = getSettings({}).mcpServers.find((server) => server.id === "opengeni")!;
  const chat = { workspaceId: crypto.randomUUID(), sessionId: crypto.randomUUID() };
  const tools = await prepareAgentTools(
    testSettings({
      sandboxBackend: "none",
      mcpServers: [{ ...builtIn, url: api.url }],
    }),
    [{ kind: "mcp", id: "opengeni" }],
    {
      ...chat,
      accountId: crypto.randomUUID(),
      turnId: crypto.randomUUID(),
      attemptId: crypto.randomUUID(),
      executionGeneration: 1,
      credentialSubjectId: "user:anna",
      connectorActionPolicy: withAppActionConfirmation(policy, {
        ...chat,
        authority: async () => ({
          kind: "workspace_access",
          subjectId: "user:anna",
          canConfirm: true,
        }),
        interactive: async () => true,
      }),
    },
  );
  try {
    await tools.ready;
    const catalog = tools.attemptToolCatalog!;
    // Programs see the same list as before: most calls of these tools just run.
    const listed = catalog.entries.filter((tool) => TOOLS.includes(tool.identity.toolName));
    expect(listed.map((tool) => tool.approval)).toEqual(TOOLS.map(() => "none"));
    const prepare = (workspaceId: string, durableApproval: boolean) =>
      tools.attemptToolEnvironment!.prepareCall(
        {
          operationId: crypto.randomUUID(),
          catalogDigest: catalog.digest,
          identity: { serverId: "opengeni", toolName: "session_get" },
          arguments: { workspaceId, sessionId: CHAT },
          caller: { kind: "codemode", subjectId: "agent:test" },
        },
        durableApproval ? { transportMeta: { durableApproval } } : undefined,
      );
    expect((await prepare(OTHER, true)).waitingForApproval).toMatchObject({ requestId });
    await expect(prepare(OTHER, false)).rejects.toThrow("approval");
    expect(reached.splice(0)).not.toContain("begin");
    const here = await prepare(chat.workspaceId, true);
    expect(here.waitingForApproval).toBeUndefined();
    await here.execute();
    expect(reached).toEqual([]);
    expect(api.calls.at(-1)).toEqual({
      tool: "session_get",
      args: { workspaceId: chat.workspaceId, sessionId: CHAT },
    });
  } finally {
    await tools.close();
  }
});
