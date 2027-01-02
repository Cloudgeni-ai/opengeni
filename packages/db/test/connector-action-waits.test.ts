import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import type { ToolReviewEditedFields } from "@opengeni/contracts";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  acceptSessionApprovalDecision,
  applySessionTurnSettlement,
  beginConnectorActionWait,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  finishConnectorActionWait,
  listStackRequests,
  getSessionTurn,
  getToolActionReview,
  listApprovedConnectorActionWaits,
  openConnectorActionWait,
  listPauseApprovals,
  peekSessionWork,
  prepareConnectorActionApproval,
  requestStillWaits,
  stopSessionWorkstreamInTransaction,
  submitHumanPromptInTransaction,
  withdrawConnectorActionWaitInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type Database,
  type DbClient,
} from "../src";

// An email waits for a person without holding the agent's turn
// (docs/decision-cards.md, "Approvals and email").
let shared: SharedTestDatabase | null = null;
let client: DbClient;

setDefaultTimeout(120_000);

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("connector-action-waits");
  if (!shared) {
    if (process.env.OPENGENI_REQUIRE_REAL_DB === "1") throw new Error("PostgreSQL required");
    return;
  }
  client = createDb(shared.appUrl);
}, 180_000);

afterAll(async () => {
  await client?.close();
  await shared?.release();
});

/** A running turn that has asked to send one email. */
async function askedToSend(
  input: { cards?: boolean; toolName?: string; personalAccount?: boolean } = {},
) {
  const sql = shared!.admin;
  const settings = input.cards === false ? {} : { decisionCardsEnabled: true };
  const [account] =
    await sql`insert into managed_accounts (name) values ('email waits') returning id`;
  const [workspace] =
    await sql`insert into workspaces (account_id, name, settings) values (${account!.id}, 'team', ${sql.json(settings)}) returning id`;
  const scope = { accountId: account!.id as string, workspaceId: workspace!.id as string };
  const member = async () => {
    const subjectId = `user:${crypto.randomUUID()}`;
    const [personal] =
      await sql`insert into workspaces (account_id, name) values (${scope.accountId}, 'personal') returning id`;
    await sql`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${scope.accountId}, ${subjectId}, 'active', ${personal!.id})`;
    await sql`insert into workspace_memberships (account_id, workspace_id, subject_id) values (${scope.accountId}, ${scope.workspaceId}, ${subjectId})`;
    return subjectId;
  };
  const alice = await member();
  const bob = await member();
  await sql`insert into workspace_inference_controls (workspace_id, account_id) values (${scope.workspaceId}, ${scope.accountId})`;
  const session = await createSession(client.db, {
    ...scope,
    subjectId: alice,
    createdBy: { kind: "subject", subjectId: alice },
    initialMessage: "",
    resources: [],
    tools: [],
    metadata: {},
    model: "test-model",
    reasoningEffort: "low",
    latencyMode: "standard",
    sandboxBackend: "none",
  });
  const [connection] = input.personalAccount
    ? await sql.begin(async (tx) => {
        await tx`select set_config('opengeni.account_id', ${scope.accountId}, true), set_config('opengeni.workspace_id', ${scope.workspaceId}, true), set_config('opengeni.subject_id', ${alice}, true)`;
        return await tx`insert into connections (account_id, workspace_id, subject_id, provider_domain, kind, credential_encrypted)
          values (${scope.accountId}, ${scope.workspaceId}, ${alice}, 'gmailmcp.googleapis.com', 'oauth2', 'fixture-ciphertext') returning id`;
      })
    : [];
  const connectionId = (connection?.id as string | undefined) ?? "session-mcp:gmail:synthetic";
  const send = async (text: string) =>
    await withWorkspaceSubjectSessionActivityRls(client.db, scope.workspaceId, alice, (tx) =>
      submitHumanPromptInTransaction(tx, {
        ...scope,
        sessionId: session.id,
        subjectId: alice,
        actor: { type: "human", subjectId: alice },
        operationKey: crypto.randomUUID(),
        delivery: "send",
        text,
        resources: [],
        model: "test-model",
        reasoningEffort: "low",
        reasoningEffortFallback: "low",
        source: "user",
        personalConnectionDelegations: connection
          ? [
              {
                serverId: "gmail",
                connectionId,
                originWorkspaceId: scope.workspaceId,
                ownerSubjectId: alice,
                providerDomain: "gmailmcp.googleapis.com",
                kind: "oauth2" as const,
              },
            ]
          : [],
      }),
    );
  await send("Write to Anna");
  const claim = async () => {
    const attemptId = crypto.randomUUID();
    const claimed = await claimSessionWorkForAttempt(client.db, scope.workspaceId, {
      sessionId: session.id,
      workflowId: `session-${session.id}`,
      workflowRunId: crypto.randomUUID(),
      attemptId,
      dispatchId: crypto.randomUUID(),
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
  const asking = await claim();
  const approvalId = crypto.randomUUID();
  const prepared = await prepareConnectorActionApproval(client.db, asking, {
    approvalId,
    connectionId,
    serverId: "gmail",
    toolName: input.toolName ?? "send_message",
    arguments: { to: ["anna@example.test"], subject: "Friday", body: "See you Friday." },
    ...(connection
      ? { defaultDecision: "ask" as const }
      : { approvalMode: "session_mcp" as const }),
    reviewContext: {
      kind: "gmail",
      email: {
        from: "mia@example.test",
        to: "anna@example.test",
        cc: "",
        bcc: "",
        subject: "Friday",
        textBody: "See you Friday.",
        htmlBody: "",
        contentSha256: "0".repeat(64),
        attachments: [],
      },
    },
  });
  if (!prepared.managed || !prepared.requestId) throw new Error("the email was not held");
  const requestId = prepared.requestId;
  const wait = async () =>
    (
      await openConnectorActionWait(client.db, asking, requestId, {
        id: approvalId,
        name: "gmail__send_message",
        display: { title: "Send an email", toolName: "send_message", connectorName: "Gmail" },
      })
    ).waits;
  /** What stands in the person's stack. */
  const stack = async () =>
    (
      await listStackRequests(
        client.db,
        { accountId: scope.accountId, subjectId: alice },
        new Set([scope.workspaceId]),
      )
    ).map(({ kind, sourceKey }) => ({ kind, sourceKey }));
  const endTurn = async (identity: typeof asking) => {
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
  const stop = async () =>
    await withWorkspaceSubjectSessionActivityRls(client.db, scope.workspaceId, alice, (db) =>
      db.transaction((tx) =>
        stopSessionWorkstreamInTransaction(tx as unknown as typeof db, {
          ...scope,
          sessionId: session.id,
          actor: { type: "human", subjectId: alice },
          operationKey: crypto.randomUUID(),
        }),
      ),
    );
  const review = async () =>
    (await getToolActionReview(client.db, {
      ...scope,
      sessionId: session.id,
      approvalId,
      viewerSubjectId: alice,
      viewerIsSignedInPerson: true,
    }))!;
  const decide = async (
    decision: "approve" | "reject",
    extra: {
      subjectId?: string;
      fields?: ToolReviewEditedFields;
      message?: string;
      shownFacts?: Array<{ label: string; value: string }>;
    } = {},
  ) =>
    await acceptSessionApprovalDecision(client.db, {
      ...scope,
      sessionId: session.id,
      subjectId: extra.subjectId ?? alice,
      payload: {
        approvalId,
        decision,
        ...(extra.message ? { message: extra.message } : {}),
        ...(extra.shownFacts ? { shownFacts: extra.shownFacts } : {}),
      },
      ...(extra.fields
        ? { edits: { actionDigest: (await review()).actionDigest, fields: extra.fields } }
        : {}),
      decidedBySignedInPerson: true,
      saidBySignedInPerson: true,
      clientEventId: crypto.randomUUID(),
    });
  const updates = async () =>
    (
      await sql`select payload -> 'connectorAction' as action, state from session_system_updates
        where session_id = ${session.id} order by created_at, id`
    ).map((row) => ({ ...(row.action as Record<string, unknown>), delivery: row.state }));
  return {
    sql,
    scope,
    session,
    alice,
    bob,
    asking,
    approvalId,
    requestId,
    wait,
    stack,
    claim,
    send,
    endTurn,
    stop,
    review,
    decide,
    updates,
  };
}

test("the turn ends, the email stays decidable, and the approved version is sent once", async () => {
  if (!shared) return;
  const chat = await askedToSend();
  const { asking, requestId, review, decide, updates } = chat;
  expect(await chat.wait()).toBe(true);
  expect(await chat.wait()).toBe(true);
  expect(await review()).toMatchObject({
    status: "pending",
    availableActions: ["approve", "reject"],
  });
  const waiting = [{ kind: "approval" as const, sourceKey: chat.approvalId }];
  expect(await chat.stack()).toEqual(waiting);
  await chat.endTurn(asking);
  expect(await chat.stack()).toEqual(waiting);
  const asked =
    await shared.admin`select sequence from session_events where session_id = ${chat.session.id} and type = 'session.approval.waiting'`;
  expect(asked).toHaveLength(1);
  const pushed = {
    workspaceId: chat.scope.workspaceId,
    subjectId: chat.alice,
    sessionId: chat.session.id,
    sequence: asked[0]!.sequence as number,
  };
  expect(await requestStillWaits(client.db, pushed)).toBe(true);
  expect((await listPauseApprovals(client.db, pushed))?.approvalIds).toEqual([chat.approvalId]);
  expect(await review()).toMatchObject({
    status: "pending",
    availableActions: ["approve", "reject"],
  });

  const fields: ToolReviewEditedFields = { body: [{ text: "See you  Monday 🎉\n\n– Mia" }] };
  const accepted = await decide("approve", { fields });
  if (accepted.action !== "accepted") throw new Error(accepted.message);
  expect(accepted.event.type).toBe("user.approvalDecision");
  expect(JSON.stringify(accepted.event)).not.toContain("Monday");
  expect(await chat.stack()).toEqual([]);
  expect(await requestStillWaits(client.db, pushed)).toBe(false);
  // The same press again is the one recorded; the opposite is refused.
  expect(await decide("reject")).toMatchObject({ action: "conflict", reason: "already_decided" });
  expect(await updates()).toMatchObject([{ state: "approved", edited: true }]);

  // The approval alone starts the chat's next turn.
  const running = await chat.claim();
  expect(running.turnId).not.toBe(asking.turnId);
  expect(await listApprovedConnectorActionWaits(client.db, running)).toMatchObject({
    ready: [{ requestId, approvedEdits: fields, announced: true }],
    lost: [],
  });
  const begun = await Promise.all([
    beginConnectorActionWait(client.db, running, requestId),
    beginConnectorActionWait(client.db, running, requestId),
  ]);
  expect(begun.filter(Boolean)).toHaveLength(1);
  expect(begun.find(Boolean)).toMatchObject({
    toolName: "send_message",
    arguments: { to: ["anna@example.test"], subject: "Friday", body: "See you Friday." },
    approvedEdits: fields,
  });
  const scope = { ...chat.scope, sessionId: chat.session.id };
  expect(
    (await finishConnectorActionWait(client.db, scope, { requestId, state: "sent" })).length,
  ).toBeGreaterThan(0);
  // Settled once: a late, different outcome changes nothing.
  expect(
    await finishConnectorActionWait(client.db, scope, { requestId, state: "not_sent" }),
  ).toEqual([]);
  expect((await review()).status).toBe("completed");
  expect((await updates()).map((update) => (update as { state?: string }).state)).toEqual([
    "approved",
    "sent",
  ]);
});

test("an email begun by a run that disappeared is reported as unknown and never sent again", async () => {
  if (!shared) return;
  const chat = await askedToSend();
  const { asking, requestId } = chat;
  await chat.wait();
  expect((await chat.decide("approve")).action).toBe("accepted");
  // Approved while the asking turn still runs: that turn may send it.
  expect(await beginConnectorActionWait(client.db, asking, requestId)).not.toBeNull();
  await chat.endTurn(asking);
  const next = await chat.claim();
  expect(await listApprovedConnectorActionWaits(client.db, next)).toEqual({
    ready: [],
    lost: [requestId],
  });
  expect(await beginConnectorActionWait(client.db, next, requestId)).toBeNull();
  // A run that lost its turn can't send either.
  await expect(beginConnectorActionWait(client.db, asking, requestId)).rejects.toThrow();
});

test("the person's own words reach the agent when they decline", async () => {
  if (!shared) return;
  const chat = await askedToSend();
  await chat.wait();
  await chat.endTurn(chat.asking);
  const shownFacts = [{ label: "To", value: "Anna Berg" }];
  const declined = await chat.decide("reject", { message: "Ask Bo first.", shownFacts });
  if (declined.action !== "accepted") throw new Error(declined.message);
  // What the card showed stays with the decision; the agent isn't told.
  expect(declined.event.payload).toMatchObject({
    messageBy: "person",
    message: "Ask Bo first.",
    shownFacts,
  });
  expect(await chat.updates()).toMatchObject([{ state: "declined", detail: "Ask Bo first." }]);
  const next = await chat.claim();
  expect(await listApprovedConnectorActionWaits(client.db, next)).toEqual({ ready: [], lost: [] });
  expect(await beginConnectorActionWait(client.db, next, chat.requestId)).toBeNull();
});

test("only the account's owner can approve an email from their own account", async () => {
  if (!shared) return;
  const chat = await askedToSend({ personalAccount: true });
  await chat.wait();
  await chat.endTurn(chat.asking);
  await expect(chat.decide("approve", { subjectId: chat.bob })).rejects.toThrow(/own account/u);
  expect((await chat.review()).status).toBe("pending");
  expect(await chat.updates()).toEqual([]);
  // The owner approves, and the turn that sends it runs on the owner's account.
  expect((await chat.decide("approve")).action).toBe("accepted");
  const next = await chat.claim();
  const turn = await getSessionTurn(client.db, chat.scope.workspaceId, next.turnId);
  expect(JSON.stringify(turn)).toContain(chat.alice);
  expect(await beginConnectorActionWait(client.db, next, chat.requestId)).not.toBeNull();
});

test("an email the agent takes back refuses a late approval, and a decided one stays", async () => {
  if (!shared) return;
  const chat = await askedToSend();
  await chat.wait();
  const takeBack = async () =>
    await withWorkspaceSubjectSessionActivityRls(
      client.db,
      chat.scope.workspaceId,
      chat.alice,
      (tx) =>
        withdrawConnectorActionWaitInTransaction(tx as Database, {
          workspaceId: chat.scope.workspaceId,
          sessionId: chat.session.id,
          approvalId: chat.approvalId,
        }),
    );
  expect(await takeBack()).toBe(true);
  expect(await takeBack()).toBe(false);
  expect(await chat.review()).toMatchObject({ status: "cancelled", availableActions: [] });
  expect(await chat.decide("approve")).toMatchObject({ action: "conflict", reason: "not_pending" });
  expect(await chat.updates()).toEqual([]);
});

test("without cards, and for a draft that sends nothing, the turn holds the action as before", async () => {
  if (!shared) return;
  for (const input of [{ cards: false }, { toolName: "create_draft" }]) {
    const chat = await askedToSend(input);
    expect(await chat.wait()).toBe(false);
    await chat.endTurn(chat.asking);
    expect((await chat.review()).status).toBe("cancelled");
  }
});

test("in a Slack thread, where approvals are answered, the turn holds the email as before", async () => {
  if (!shared) return;
  const chat = await askedToSend();
  await chat.sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`insert into slack_interactions (account_id, workspace_id, connection_id, slack_team_id,
        slack_channel_id, slack_thread_ts, route_key, triggering_provider_event_id,
        owning_subject_id, visibility, session_reservation_id, session_id)
      values (${chat.scope.accountId}, ${chat.scope.workspaceId}, ${crypto.randomUUID()}, 'T1', 'C1',
        '1.0', ${crypto.randomUUID()}, ${crypto.randomUUID()}, ${chat.alice}, 'workspace',
        ${chat.session.id}, ${chat.session.id})`;
  });
  expect(await chat.wait()).toBe(false);
  expect(
    await chat.sql`select 1 from session_events where session_id = ${chat.session.id} and type = 'session.approval.waiting'`,
  ).toHaveLength(0);
});

test("an automation that listens for approvals hears of a waiting email", async () => {
  if (!shared) return;
  const chat = await askedToSend();
  await chat.sql`insert into event_sources (account_id, workspace_id, kind, name, visibility,
      owner_subject_id, created_by_subject_id)
    values (${chat.scope.accountId}, ${chat.scope.workspaceId}, 'workspace', 'This workspace',
      'private', ${chat.alice}, ${chat.alice})`;
  expect(await chat.wait()).toBe(true);
  const facts = await chat.sql`select type, data from workspace_activity_events
    where session_id = ${chat.session.id} and type like 'session.%'`;
  expect(facts.map(({ type, data }) => ({ type, data }))).toEqual([
    { type: "session.requiresAction", data: { tools: ["send_message"] } },
  ]);
});

test("an email approved after Stop starts a turn that sends it; a decline doesn't", async () => {
  if (!shared) return;
  for (const decision of ["approve", "reject"] as const) {
    const chat = await askedToSend();
    await chat.wait();
    await chat.endTurn(chat.asking);
    await chat.stop();
    expect((await chat.review()).status).toBe("pending");
    expect((await chat.decide(decision)).action).toBe("accepted");
    if (decision === "reject") {
      await expect(chat.claim()).rejects.toThrow("claim failed");
      continue;
    }
    const work = await peekSessionWork(client.db, chat.scope.workspaceId, chat.session.id);
    expect(JSON.stringify(work)).not.toContain('"none"');
    const next = await chat.claim();
    expect(await beginConnectorActionWait(client.db, next, chat.requestId)).not.toBeNull();
  }
});

test("Stop keeps an approval the agent hasn't read, and the next turn sends the email", async () => {
  if (!shared) return;
  const chat = await askedToSend();
  await chat.wait();
  await chat.endTurn(chat.asking);
  await chat.decide("approve");
  await chat.stop();
  expect(await chat.updates()).toMatchObject([{ state: "approved", delivery: "pending" }]);
  await expect(chat.claim()).rejects.toThrow("claim failed");
  await chat.send("Go on");
  const next = await chat.claim();
  expect((await listApprovedConnectorActionWaits(client.db, next)).ready).toHaveLength(1);
});

test("an archived chat offers no decision until it is restored", async () => {
  if (!shared) return;
  const chat = await askedToSend();
  await chat.wait();
  await chat.endTurn(chat.asking);
  const archive = async (at: Date | null) =>
    await chat.sql.begin(async (tx) => {
      await tx`set local session_replication_role = replica`;
      await tx`update sessions set archived_at = ${at} where id = ${chat.session.id}`;
    });
  await archive(new Date());
  expect((await chat.review()).availableActions).toEqual([]);
  await archive(null);
  expect((await chat.review()).availableActions).toEqual(["approve", "reject"]);
});

test("a chat that works for no person holds the turn as before", async () => {
  if (!shared) return;
  const chat = await askedToSend();
  await chat.sql.begin(async (tx) => {
    await tx`set local session_replication_role = replica`;
    await tx`update sessions set owner_subject_id = null, owner_organization_membership_id = null, created_by_subject_id = 'api_key:synthetic'
      where id = ${chat.session.id}`;
  });
  expect(await chat.wait()).toBe(false);
});
