import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { RunContext } from "@openai/agents";
import type { ToolReviewEditedFields } from "@opengeni/contracts";
import {
  acceptSessionApprovalDecision,
  applySessionTurnSettlement,
  beginConnectorActionExecution,
  beginConnectorActionWait,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  completeConnectorActionExecution,
  createDb,
  createSession,
  finishConnectorActionWait,
  getSessionTurn,
  getToolActionReview,
  listApprovedConnectorActionWaits,
  openConnectorActionWait,
  prepareConnectorActionApproval,
  previewConnectorActionApproval,
  readApprovedConnectorActionEdits,
  submitHumanPromptInTransaction,
  upsertConnectorActionPolicy,
  withWorkspaceSubjectSessionActivityRls,
  type ConnectorActionAttemptIdentity,
} from "@opengeni/db";
import { buildOpenGeniAgent, prepareAgentTools } from "@opengeni/runtime";
import { testSettings } from "@opengeni/testing/settings";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";

import {
  createWaitingEmails,
  waitingEmailApproval,
} from "../src/activities/agent-turn/waiting-emails";

// A model's email through the real approval ledger, tool gateway and Gmail
// adapter; only Google itself is a stand-in.

let shared: SharedTestDatabase;
let client: ReturnType<typeof createDb>;

setDefaultTimeout(120_000);

beforeAll(async () => {
  const acquired = await acquireSharedTestDatabase("waiting-emails");
  if (!acquired) throw new Error("PostgreSQL test database unavailable");
  shared = acquired;
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const EMAIL = { to: ["anna@example.test"], subject: "Friday", body: "See you Friday." };

async function chat() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(client.db, {
    accountExternalSource: "test",
    accountExternalId: `account-${suffix}`,
    accountName: "Waiting emails",
    workspaceExternalSource: "test",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Waiting emails",
    subjectId: `user:${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const scope = { accountId: grant.accountId, workspaceId: grant.workspaceId! };
  await shared.admin`update workspaces set settings = settings || '{"decisionCardsEnabled": true}'::jsonb where id = ${scope.workspaceId}`;
  const session = await createSession(client.db, {
    ...scope,
    subjectId: grant.subjectId,
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    initialMessage: "write to Anna",
    resources: [],
    metadata: {},
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  await withWorkspaceSubjectSessionActivityRls(
    client.db,
    scope.workspaceId,
    grant.subjectId,
    (db) =>
      db.transaction((tx) =>
        submitHumanPromptInTransaction(tx as unknown as typeof db, {
          ...scope,
          sessionId: session.id,
          subjectId: grant.subjectId,
          actor: { type: "human", subjectId: grant.subjectId },
          operationKey: crypto.randomUUID(),
          delivery: "send",
          text: "write to Anna",
          resources: [],
          reasoningEffortFallback: "low",
          source: "user",
        }),
      ),
  );
  const connectionId = crypto.randomUUID();
  const claim = async (): Promise<ConnectorActionAttemptIdentity> => {
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      dispatchId: crypto.randomUUID(),
      attemptId,
      trigger: { kind: "next" },
    });
    if (claimed.action !== "claimed") throw new Error(`claim failed: ${claimed.action}`);
    return {
      ...scope,
      sessionId: session.id,
      turnId: claimed.turn.id,
      attemptId,
      executionGeneration: claimed.turn.executionGeneration,
      initiator: claimed.turn.initiator,
    };
  };
  const endTurn = async (identity: ConnectorActionAttemptIdentity) => {
    const turn = (await getSessionTurn(client.db, scope.workspaceId, identity.turnId))!;
    await applySessionTurnSettlement(client.db, scope.workspaceId, {
      sessionId: session.id,
      turnId: identity.turnId,
      triggerEventId: turn.triggerEventId,
      attemptId: identity.attemptId,
      turnStatus: "completed",
      sessionStatus: "idle",
      activeTurnId: null,
      events: [],
    });
  };
  const sent: string[] = [];
  /** One attempt's tools over the ledger, wired as the worker wires them. */
  const attempt = async (
    identity: ConnectorActionAttemptIdentity,
    options: { connectionId?: string; google?: () => Response; gmail?: boolean } = {},
  ) => {
    const warnings: string[] = [];
    let tools: Awaited<ReturnType<typeof prepareAgentTools>> | undefined;
    const waiting = createWaitingEmails({
      ledger: {
        open: async (requestId, call) =>
          (
            await openConnectorActionWait(
              client.db,
              identity,
              requestId,
              waitingEmailApproval(tools?.mcpServers ?? [], call),
            )
          ).waits,
        list: () => listApprovedConnectorActionWaits(client.db, identity),
        begin: (requestId) => beginConnectorActionWait(client.db, identity, requestId),
        finish: (outcome) =>
          finishConnectorActionWait(client.db, { ...scope, sessionId: session.id }, outcome),
      },
      available: async () => true,
      environment: async () => ((await tools?.ready) ?? tools)?.attemptToolEnvironment,
      subjectId: `sandbox:${identity.attemptId}`,
      publish: async () => undefined,
      warn: (text) => warnings.push(text),
    });
    const policy = waiting.withWaitingEmails({
      preview: (call) => previewConnectorActionApproval(client.db, identity, call),
      prepare: (call) => prepareConnectorActionApproval(client.db, identity, call),
      approvedEdits: (call) => readApprovedConnectorActionEdits(client.db, identity, call),
      begin: (call) => beginConnectorActionExecution(client.db, identity, call),
      complete: async ({ requestId, outcome }) => {
        await completeConnectorActionExecution(client.db, {
          ...scope,
          requestId,
          attemptId: identity.attemptId,
          outcome,
        });
      },
    });
    const settings = testSettings({
      sandboxBackend: "none",
      mcpServers: [
        {
          id: "gmail",
          url: "https://gmailmcp.googleapis.com/mcp/v1",
          allowedTools: ["send_message"],
          requireApproval: ["send_message"],
          connectionRef: {
            providerDomain: "gmailmcp.googleapis.com",
            kind: "oauth2",
            subjectScope: "subject",
          },
        },
      ],
    });
    tools = await prepareAgentTools(
      settings,
      options.gmail === false ? [] : [{ kind: "mcp", id: "gmail" }],
      {
        ...identity,
        credentialSubjectId: grant.subjectId,
        resolveCredential: async () => ({
          status: "ok",
          headers: { authorization: "Bearer synthetic" },
          connectionId: options.connectionId ?? connectionId,
        }),
        mcpFetchImpl: async (request, init) => {
          const url = new URL(request.toString());
          if (!url.pathname.endsWith("/messages/send")) {
            return Response.json({ emailAddress: "mia@example.test" });
          }
          const { raw } = JSON.parse(String(init?.body)) as { raw: string };
          sent.push(Buffer.from(raw, "base64url").toString());
          return options.google?.() ?? Response.json({ id: "sent-1", threadId: "thread-1" });
        },
        connectorActionPolicy: policy,
      },
    );
    const prepared = tools;
    return {
      waiting,
      warnings,
      /** The model calls send_message. */
      ask: async () => {
        const agent = buildOpenGeniAgent(settings, [], {
          toolPreparationReady: prepared.ready,
          mcpServers: prepared.mcpServers,
          resolvedMcpConnectionIds: prepared.resolvedMcpConnectionIds,
          connectorActionPolicy: policy,
        });
        const tool = (await agent.getMcpTools(new RunContext())).find(
          (candidate) => candidate.type === "function" && candidate.name.endsWith("send_message"),
        );
        if (tool?.type !== "function") throw new Error("send tool missing");
        const callId = crypto.randomUUID();
        const pauses = await tool.needsApproval(new RunContext(), EMAIL, callId);
        const result = pauses
          ? null
          : await tool.invoke(new RunContext(), JSON.stringify(EMAIL), {
              toolCall: {
                type: "function_call",
                callId,
                name: tool.name,
                arguments: JSON.stringify(EMAIL),
              },
            } as never);
        return { callId, pauses, result };
      },
      close: async () => await prepared.close(),
    };
  };
  const review = async (approvalId: string) =>
    (await getToolActionReview(client.db, {
      ...scope,
      sessionId: session.id,
      approvalId,
      viewerSubjectId: grant.subjectId,
      viewerIsSignedInPerson: true,
    }))!;
  const approve = async (approvalId: string, fields?: ToolReviewEditedFields) => {
    const accepted = await acceptSessionApprovalDecision(client.db, {
      ...scope,
      sessionId: session.id,
      subjectId: grant.subjectId,
      payload: { approvalId, decision: "approve" },
      ...(fields
        ? { edits: { actionDigest: (await review(approvalId)).actionDigest, fields } }
        : {}),
      decidedBySignedInPerson: true,
      saidBySignedInPerson: true,
      clientEventId: crypto.randomUUID(),
    });
    expect(accepted.action).toBe("accepted");
  };
  const news = async () =>
    (
      await shared.admin`select payload -> 'connectorAction' as action from session_system_updates
        where session_id = ${session.id} order by created_at, id`
    ).map((row) => row.action as { state: string; detail?: string });
  return { scope, grant, connectionId, claim, endTurn, attempt, sent, review, approve, news };
}

/** An email asked for in one turn and approved after it ended. */
async function approvedLater(options: { fields?: ToolReviewEditedFields; blocked?: boolean } = {}) {
  const fixture = await chat();
  const asking = await fixture.claim();
  const first = await fixture.attempt(asking);
  const { callId, pauses, result } = await first.ask();
  expect(pauses).toBe(false);
  expect(JSON.stringify(result)).toContain("Not sent yet: the email is waiting");
  await first.close();
  await fixture.endTurn(asking);
  expect(fixture.sent).toEqual([]);
  await fixture.approve(callId, options.fields);
  if (options.blocked) {
    await upsertConnectorActionPolicy(client.db, {
      ...fixture.scope,
      subjectId: fixture.grant.subjectId,
      connectionId: fixture.connectionId,
      serverId: "gmail",
      toolName: "send_message",
      actionName: "*",
      policy: "block",
    });
  }
  return { ...fixture, callId, next: await fixture.claim() };
}

test("the agent goes on, and a later turn sends the version the person approved, once", async () => {
  const email = await approvedLater({ fields: { body: [{ text: "See you Monday instead." }] } });
  const turn = await email.attempt(email.next);
  try {
    const both = await Promise.all([turn.waiting.sendApproved(), turn.waiting.sendApproved()]);
    expect(both).toContain(true);
    expect(await turn.waiting.sendApproved()).toBe(false);
    expect(email.sent).toHaveLength(1);
    expect(email.sent[0]).toContain("anna@example.test");
    expect(email.sent[0]).not.toContain("See you Friday.");
    const body = Buffer.from("See you Monday instead.");
    expect(
      email.sent[0]!.includes(body.toString()) ||
        email.sent[0]!.includes(body.toString("base64").slice(0, 28)),
    ).toBe(true);
    expect((await email.review(email.callId)).status).toBe("completed");
    const news = await email.news();
    expect(news.map(({ state }) => state)).toEqual(["approved", "sent"]);
    // What Gmail named it, and the text that went out.
    expect(news.at(-1)?.detail).toContain("sent-1");
    expect(news.at(-1)?.detail).toContain("thread-1");
    expect(news.at(-1)?.detail).toContain("changedByPerson");
    expect(news.at(-1)?.detail).toContain("See you Monday instead.");
    expect(turn.warnings).toEqual([]);
  } finally {
    await turn.close();
  }
});

test("an email approved while the agent still works is sent in that turn", async () => {
  const fixture = await chat();
  const turn = await fixture.attempt(await fixture.claim());
  try {
    const { callId } = await turn.ask();
    expect(await turn.waiting.sendApproved()).toBe(false);
    await fixture.approve(callId);
    expect(await turn.waiting.sendApproved()).toBe(true);
    expect(fixture.sent).toHaveLength(1);
  } finally {
    await turn.close();
  }
});

test("another account, a blocked tool and a missing connector send nothing and say why", async () => {
  for (const change of ["account", "blocked", "missing"] as const) {
    const email = await approvedLater({ blocked: change === "blocked" });
    const turn = await email.attempt(email.next, {
      ...(change === "account" ? { connectionId: crypto.randomUUID() } : {}),
      ...(change === "missing" ? { gmail: false } : {}),
    });
    try {
      expect(await turn.waiting.sendApproved()).toBe(true);
      expect(email.sent).toEqual([]);
      expect((await email.news()).at(-1)).toMatchObject({
        state: "not_sent",
        detail: expect.stringContaining(change === "blocked" ? "blocked" : "not sent"),
      });
    } finally {
      await turn.close();
    }
  }
});

test("a lost answer from Google is reported as unknown and never sent again", async () => {
  const email = await approvedLater();
  const turn = await email.attempt(email.next, {
    google: () => {
      throw new Error("synthetic lost response");
    },
  });
  try {
    expect(await turn.waiting.sendApproved()).toBe(true);
    expect((await email.news()).at(-1)).toMatchObject({ state: "unknown" });
    expect(await turn.waiting.sendApproved()).toBe(false);
    expect(email.sent).toHaveLength(1);
  } finally {
    await turn.close();
  }
});
