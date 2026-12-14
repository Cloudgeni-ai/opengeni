import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  acceptSessionApprovalDecision,
  applySessionTurnSettlement,
  appendSessionEvents,
  approvalReviewTitles,
  bootstrapWorkspace,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSession,
  initializeSessionStartAtomically,
  listSessionsForSubject,
} from "../src/index";

const requireRealDatabase = process.env.OPENGENI_REQUIRE_REAL_DB === "1";
let shared: SharedTestDatabase | null = null;
let client: ReturnType<typeof createDb> | null = null;

setDefaultTimeout(60_000);

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("session-input-wait-reason");
  if (!shared) {
    if (requireRealDatabase) throw new Error("PostgreSQL test database unavailable");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
}, 60_000);

const db = () => client!.db;

async function startTurn() {
  const suffix = crypto.randomUUID();
  const access = await bootstrapWorkspace(db(), {
    accountExternalSource: "session-input-wait-reason",
    accountExternalId: `account-${suffix}`,
    accountName: "Input wait reason",
    workspaceExternalSource: "session-input-wait-reason",
    workspaceExternalId: `workspace-${suffix}`,
    workspaceName: "Input wait reason",
    subjectId: `user:${suffix}`,
  });
  const grant = access.workspaceGrants[0]!;
  const workspaceId = grant.workspaceId!;
  const session = await createSession(db(), {
    accountId: grant.accountId,
    workspaceId,
    initialMessage: "push both branches",
    resources: [],
    tools: [],
    metadata: {},
    createdBy: { kind: "subject", subjectId: grant.subjectId },
    model: "scripted-model",
    reasoningEffort: "medium" as const,
    latencyMode: "standard" as const,
    sandboxBackend: "none",
  });
  await initializeSessionStartAtomically(db(), {
    accountId: grant.accountId,
    workspaceId,
    sessionId: session.id,
    clientEventId: `initial:${session.id}`,
    reasoningEffortFallback: "low",
    createdEventPayload: {},
    goal: null,
  });
  const attemptId = crypto.randomUUID();
  const claimed = await claimSessionWorkForAttempt(db(), workspaceId, {
    sessionId: session.id,
    workflowId: `session-${session.id}`,
    workflowRunId: crypto.randomUUID(),
    attemptId,
    dispatchId: `dispatch-${crypto.randomUUID()}`,
    trigger: { kind: "next" },
  });
  if (claimed.action !== "claimed") throw new Error("turn was not claimed");
  return { grant, workspaceId, session, turn: claimed.turn, attemptId };
}

type Started = Awaited<ReturnType<typeof startTurn>>;

async function pause(started: Started, events: Array<{ type: string; payload: unknown }>) {
  const settled = await applySessionTurnSettlement(db(), started.workspaceId, {
    sessionId: started.session.id,
    turnId: started.turn.id,
    triggerEventId: started.turn.triggerEventId,
    attemptId: started.attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: started.turn.id,
    runState: {
      serializedRunState: JSON.stringify({ version: 1, interrupted: true }),
      pendingApprovals: events.flatMap((event) =>
        event.type === "session.requiresAction"
          ? (event.payload as { approvals: Array<{ id: string }> }).approvals
          : [],
      ),
      humanInputRequests: events.flatMap((event) =>
        event.type === "session.humanInput.requested"
          ? [
              {
                ...(event.payload as { request: { id: string } }).request,
                toolCallId: "ask-call",
              } as never,
            ]
          : [],
      ),
    },
    events: [
      ...(events as Parameters<typeof appendSessionEvents>[3]),
      { type: "session.status.changed", payload: { status: "requires_action" } },
    ],
  });
  expect(settled.action).toBe("settled");
}

async function waitingOn(started: Started) {
  const single = await getSession(db(), started.workspaceId, started.session.id);
  const listed = await listSessionsForSubject(db(), started.workspaceId, {
    subjectId: started.grant.subjectId,
    limit: 20,
  });
  const row = [...listed.pinned, ...listed.sessions].find(
    (session) => session.id === started.session.id,
  );
  expect(row?.waitingOn ?? null).toEqual(single?.waitingOn ?? null);
  return single?.waitingOn ?? null;
}

const attach = {
  id: "call-attach",
  name: "github_repository_attach",
  arguments: '{"repository":"acme/api"}',
  display: {
    title: "Attach acme/api to this chat",
    toolName: "github_repository_attach",
    connector: "GitHub",
  },
};

describe("waitingOn says what the open card asks", () => {
  test("an approval pause names its card title on the chat and in the list", async () => {
    if (!client) return;
    const started = await startTurn();
    await pause(started, [
      {
        type: "session.requiresAction",
        payload: {
          approvals: [
            attach,
            { id: "call-slack", name: "mcp_slack__send_message", arguments: "{}" },
          ],
        },
      },
    ]);
    expect(await waitingOn(started)).toMatchObject({
      source: "input",
      subjectId: started.grant.subjectId,
      reason: "Attach acme/api to this chat (GitHub) (+1 more)",
    });

    // A decision resumes the turn; the waiting line goes with the pause.
    const decided = await acceptSessionApprovalDecision(db(), {
      accountId: started.grant.accountId,
      workspaceId: started.workspaceId,
      sessionId: started.session.id,
      subjectId: started.grant.subjectId,
      payload: { approvalId: "call-attach", decision: "approve" },
    });
    expect(decided.action).toBe("accepted");
    // The decided approval leaves the line; the one still waiting leads.
    expect((await waitingOn(started))?.reason).toBe("Send message");
  });

  test("the card's own review title leads the display title", async () => {
    if (!client) return;
    const started = await startTurn();
    // As the worker records a repository attach: a generic display title,
    // and the card's title on the call's connector action request.
    await pause(started, [
      {
        type: "session.requiresAction",
        payload: {
          approvals: [
            {
              ...attach,
              display: { title: "Github repository attach", toolName: "github_repository_attach" },
            },
          ],
        },
      },
    ]);
    expect((await waitingOn(started))?.reason).toBe("Github repository attach");
    await shared!.admin`
      insert into connector_action_requests
        (account_id, workspace_id, session_id, turn_id, creation_attempt_id,
         creation_execution_generation, approval_id, initiator_kind, initiator_subject_id,
         connection_id, server_id, tool_name, action_name, policy_source, policy_decision,
         action_fingerprint, review_context, status)
      values (${started.grant.accountId}, ${started.workspaceId}, ${started.session.id},
        ${started.turn.id}, ${started.attemptId}, ${started.turn.executionGeneration},
        'call-attach', 'subject', ${started.grant.subjectId}, 'session-mcp:opengeni:hash',
        'opengeni', 'github_repository_attach', 'github_repository_attach', 'default', 'ask',
        ${"f".repeat(64)},
        ${shared!.admin.json({ kind: "generic", title: "Attach acme/api to this chat" })},
        'pending')`;
    expect((await waitingOn(started))?.reason).toBe("Attach acme/api to this chat");
    // The worker names the pause's approvals with the same titles; a Gmail
    // review words its own, so it has none to give.
    await shared!.admin`
      insert into connector_action_requests
        (account_id, workspace_id, session_id, turn_id, creation_attempt_id,
         creation_execution_generation, approval_id, initiator_kind, initiator_subject_id,
         connection_id, server_id, tool_name, action_name, policy_source, policy_decision,
         action_fingerprint, review_context, status)
      values (${started.grant.accountId}, ${started.workspaceId}, ${started.session.id},
        ${started.turn.id}, ${started.attemptId}, ${started.turn.executionGeneration},
        'call-gmail', 'subject', ${started.grant.subjectId}, 'session-mcp:gmail:hash',
        'gmail', 'batch_modify_messages', 'batch_modify_messages', 'default', 'ask',
        ${"e".repeat(64)},
        ${shared!.admin.json({ kind: "gmail", title: "Modify messages" })},
        'pending')`;
    const titles = await approvalReviewTitles(db(), {
      accountId: started.grant.accountId,
      workspaceId: started.workspaceId,
      sessionId: started.session.id,
      turnId: started.turn.id,
      approvalIds: ["call-attach", "call-gmail", "call-unknown"],
    });
    expect([...titles]).toEqual([["call-attach", "Attach acme/api to this chat"]]);
  });

  test("a later pause without display keeps the words the first one showed", async () => {
    if (!client) return;
    const started = await startTurn();
    await pause(started, [{ type: "session.requiresAction", payload: { approvals: [attach] } }]);
    await appendSessionEvents(db(), started.workspaceId, started.session.id, [
      {
        type: "session.requiresAction",
        turnId: started.turn.id,
        payload: { approvals: [{ id: "call-attach", name: "github_repository_attach" }] },
      },
    ]);
    expect((await waitingOn(started))?.reason).toBe("Attach acme/api to this chat (GitHub)");
  });

  test("a question pause names its first prompt", async () => {
    if (!client) return;
    const started = await startTurn();
    await pause(started, [
      {
        type: "session.humanInput.requested",
        payload: {
          request: {
            id: crypto.randomUUID(),
            questions: [{ id: "region", kind: "text", prompt: "Which region should I deploy to?" }],
            allowSkip: false,
            expiresAt: null,
          },
        },
      },
    ]);
    expect((await waitingOn(started))?.reason).toBe("Which region should I deploy to?");
  });

  test("a question with a label is named by its label, as its card titles it", async () => {
    if (!client) return;
    const started = await startTurn();
    await pause(started, [
      {
        type: "session.humanInput.requested",
        payload: {
          request: {
            id: crypto.randomUUID(),
            questions: [
              {
                id: "branch",
                kind: "text",
                label: "Which branch?",
                prompt: "Which branch should I open the pull request against?",
              },
            ],
            allowSkip: false,
            expiresAt: null,
          },
        },
      },
    ]);
    expect((await waitingOn(started))?.reason).toBe("Which branch?");
  });
});
