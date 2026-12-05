import { afterAll, beforeAll, expect, test } from "bun:test";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  createAgent,
  createDb,
  createSession,
  getSessionTurn,
  getToolActionReview,
  prepareConnectorActionApproval,
  saveRunState,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "../src";

// An update's approval shows what it changes against the values saved when
// it was asked, and says so when the record moved on before anyone decided.
let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("tool-action-review-changes");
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

const instructions = "Build Opengeni.\n\n## Principles\n- Never break production.";

test("a waiting agent update lists its changes and notices when the agent changed since", async () => {
  if (!shared) return;
  const sql = shared.admin;
  const [account] =
    await sql`insert into managed_accounts (name) values ('review changes') returning id`;
  const [workspace] =
    await sql`insert into workspaces (account_id, name) values (${account!.id}, 'team') returning id`;
  const scope = { accountId: account!.id as string, workspaceId: workspace!.id as string };
  const alice = `user:${crypto.randomUUID()}`;
  const [personal] =
    await sql`insert into workspaces (account_id, name) values (${scope.accountId}, 'personal') returning id`;
  await sql`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${scope.accountId}, ${alice}, 'active', ${personal!.id})`;
  await sql`insert into workspace_memberships (account_id, workspace_id, subject_id, permissions) values (${scope.accountId}, ${scope.workspaceId}, ${alice}, ${sql.json(["workspace:read", "sessions:read"])})`;
  await sql`insert into workspace_inference_controls (workspace_id, account_id) values (${scope.workspaceId}, ${scope.accountId})`;
  const { agent } = await createAgent(client.db, scope, {
    visibility: "workspace",
    ownerSubjectId: null,
    name: "Engineer",
    description: "",
    avatar: null,
    instructions,
    firstMessage: "",
    memoryEnabled: false,
    origin: "app",
    sourceSessionId: null,
    createdBySubjectId: alice,
    maxPerWorkspace: 500,
  });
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
  await withWorkspaceSubjectSessionActivityRls(client.db, scope.workspaceId, alice, (tx) =>
    submitHumanPromptInTransaction(tx, {
      ...scope,
      sessionId: session.id,
      subjectId: alice,
      actor: { type: "human", subjectId: alice },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text: "Add a rule to the Engineer",
      resources: [],
      model: "test-model",
      reasoningEffort: "low",
      reasoningEffortFallback: "low",
      source: "user",
    }),
  );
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
  const turn = (await getSessionTurn(client.db, scope.workspaceId, claimed.turn.id))!;
  const identity = {
    ...scope,
    sessionId: session.id,
    turnId: turn.id,
    attemptId,
    executionGeneration: claimed.turn.executionGeneration,
    initiator: turn.initiator,
  };
  const approvalId = crypto.randomUUID();
  const added = `${instructions}\n- Fix what is broken, not the symptom.`;
  await prepareConnectorActionApproval(client.db, identity, {
    approvalId,
    connectionId: "session-mcp:opengeni:synthetic",
    serverId: "opengeni",
    toolName: "admin_action_call",
    arguments: {
      id: "updateAgent",
      pathParameters: { workspaceId: scope.workspaceId, agentId: agent.id },
      body: { expectedVersion: agent.version, instructions: added, memoryEnabled: false },
    },
    approvalMode: "session_mcp",
    reviewContext: {
      kind: "generic",
      title: "Update agent “Engineer”?",
      targetFacts: [
        { label: "Instructions", value: "+1 line" },
        { label: "Memory", value: "Changed" },
      ],
      before: {
        values: { instructions, memoryEnabled: true },
        revision: String(agent.version),
        subjectId: alice,
      },
    },
  });
  await saveRunState(client.db, {
    ...identity,
    expectedExecutionGeneration: identity.executionGeneration,
    expectedAttemptId: attemptId,
    serializedRunState: "{}",
    pendingApprovals: [{ id: approvalId, name: "opengeni__admin_action_call" }],
  });
  await applySessionTurnSettlement(client.db, scope.workspaceId, {
    sessionId: session.id,
    turnId: turn.id,
    triggerEventId: turn.triggerEventId,
    attemptId,
    turnStatus: "requires_action",
    sessionStatus: "requires_action",
    activeTurnId: turn.id,
    events: [],
  });
  const review = () =>
    getToolActionReview(client.db, {
      ...scope,
      sessionId: session.id,
      approvalId,
      viewerSubjectId: alice,
    });

  const waiting = await review();
  // Only what changes, old against new.
  expect(waiting?.changes).toEqual([
    {
      key: "instructions",
      label: "Instructions",
      format: "text",
      before: instructions,
      after: added,
    },
    { key: "memoryEnabled", label: "Memory", format: "value", before: "On", after: "Off" },
  ]);
  expect(waiting?.changeKind).toBe("update");
  expect(waiting).not.toHaveProperty("changedSinceRequested");
  // The card's line is the change, not when the agent was made; the saved
  // "Changed" gets its values for the person who asked.
  expect(waiting?.fields.map((field) => [field.label, field.preview])).toEqual([
    ["Instructions", "+1 line"],
    ["Memory", "On → Off"],
  ]);

  // Someone edits the agent before anyone decides: the review says so.
  await sql`update agents set version = version + 1 where id = ${agent.id}`;
  expect((await review())?.changedSinceRequested).toBe(true);

  // A member who can't see the agent now isn't shown its saved values.
  const bob = `user:${crypto.randomUUID()}`;
  const [bobPersonal] =
    await sql`insert into workspaces (account_id, name) values (${scope.accountId}, 'bob') returning id`;
  await sql`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${scope.accountId}, ${bob}, 'active', ${bobPersonal!.id})`;
  await sql`insert into workspace_memberships (account_id, workspace_id, subject_id, permissions) values (${scope.accountId}, ${scope.workspaceId}, ${bob}, ${sql.json(["workspace:read", "sessions:read"])})`;
  const asBob = () =>
    getToolActionReview(client.db, {
      ...scope,
      sessionId: session.id,
      approvalId,
      viewerSubjectId: bob,
    });
  expect((await asBob())?.changes).toHaveLength(2);
  await sql`update agents set visibility = 'private', owner_subject_id = ${alice} where id = ${agent.id}`;
  const hidden = await asBob();
  expect(hidden?.changes).toBeUndefined();
  expect(hidden).not.toHaveProperty("changedSinceRequested");
  // Bob's card names what changes, never Memory's values.
  expect(hidden?.fields.map((field) => [field.label, field.preview])).toEqual([
    ["Instructions", "+1 line"],
    ["Memory", "Changed"],
  ]);
  // Alice, whom it was read as, sees it as it was, even once she no longer could.
  await sql`update agents set owner_subject_id = ${`user:${crypto.randomUUID()}`} where id = ${agent.id}`;
  expect((await review())?.changes).toHaveLength(2);
  expect((await asBob())?.changes).toBeUndefined();
  // Fetched with nobody looking (a Slack thread): counts and "Changed" only.
  const unseen = await getToolActionReview(client.db, {
    ...scope,
    sessionId: session.id,
    approvalId,
  });
  expect(unseen?.changes).toBeUndefined();
  expect(unseen?.fields.map((field) => [field.label, field.preview])).toEqual([
    ["Instructions", "+1 line"],
    ["Memory", "Changed"],
  ]);
}, 180_000);
