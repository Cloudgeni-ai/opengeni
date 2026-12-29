import { afterAll, beforeAll, expect, test } from "bun:test";
import { approvableUnseen, toolReviewReach } from "@opengeni/contracts/tool-review-reach";
import { acquireSharedTestDatabase, type SharedTestDatabase } from "@opengeni/testing/shared-pg";
import {
  applySessionTurnSettlement,
  claimSessionWorkForAttempt,
  createDb,
  createSession,
  getSessionTurn,
  getToolActionReview,
  getToolReviewDetailsPage,
  prepareConnectorActionApproval,
  saveRunState,
  submitHumanPromptInTransaction,
  withWorkspaceSubjectSessionActivityRls,
  type DbClient,
} from "../src";

// Current values a paired read saved with an approval: shown to the person
// they were read as (an app action) or through whose connection they were
// read (another server), never to anyone else.
let shared: SharedTestDatabase | null = null;
let client: DbClient;

beforeAll(async () => {
  shared = await acquireSharedTestDatabase("tool-action-review-current-values");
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

async function waitingApproval(call: {
  serverId: string;
  toolName: string;
  connectionId: string;
  approvalMode?: "session_mcp";
  arguments: Record<string, unknown> | ((sessionId: string) => Record<string, unknown>);
  reviewContext: (asker: string) => Record<string, unknown>;
}) {
  const sql = shared!.admin;
  const [account] =
    await sql`insert into managed_accounts (name) values ('current values') returning id`;
  const [workspace] =
    await sql`insert into workspaces (account_id, name) values (${account!.id}, 'team') returning id`;
  const scope = { accountId: account!.id as string, workspaceId: workspace!.id as string };
  const member = async (name: string) => {
    const subject = `user:${crypto.randomUUID()}`;
    const [personal] =
      await sql`insert into workspaces (account_id, name) values (${scope.accountId}, ${name}) returning id`;
    await sql`insert into organization_memberships (account_id, subject_id, status, personal_workspace_id) values (${scope.accountId}, ${subject}, 'active', ${personal!.id})`;
    await sql`insert into workspace_memberships (account_id, workspace_id, subject_id, permissions) values (${scope.accountId}, ${scope.workspaceId}, ${subject}, ${sql.json(["workspace:read", "sessions:read"])})`;
    return subject;
  };
  const alice = await member("alice");
  const bob = await member("bob");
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
  await withWorkspaceSubjectSessionActivityRls(client.db, scope.workspaceId, alice, (tx) =>
    submitHumanPromptInTransaction(tx, {
      ...scope,
      sessionId: session.id,
      subjectId: alice,
      actor: { type: "human", subjectId: alice },
      operationKey: crypto.randomUUID(),
      delivery: "send",
      text: "Change it",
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
  await prepareConnectorActionApproval(client.db, identity, {
    approvalId,
    ...call,
    arguments: typeof call.arguments === "function" ? call.arguments(session.id) : call.arguments,
    reviewContext: call.reviewContext(alice),
    defaultDecision: "ask",
  } as never);
  await saveRunState(client.db, {
    ...identity,
    expectedExecutionGeneration: identity.executionGeneration,
    expectedAttemptId: attemptId,
    serializedRunState: "{}",
    pendingApprovals: [{ id: approvalId, name: `${call.serverId}__${call.toolName}` }],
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
  const review = (viewerSubjectId?: string) =>
    getToolActionReview(client.db, {
      ...scope,
      sessionId: session.id,
      approvalId,
      ...(viewerSubjectId ? { viewerSubjectId } : {}),
    });
  return { alice, bob, scope, sessionId: session.id, approvalId, review };
}

test("an outside service's update shows its read values to the person who asked only", async () => {
  if (!shared) return;
  const { alice, bob, review } = await waitingApproval({
    serverId: "linear",
    toolName: "save_issue",
    connectionId: crypto.randomUUID(),
    arguments: {
      id: "ENG-749",
      state: "In Progress",
      patch: [{ op: "replace", old_string: "TODO", new_string: "Done" }],
    },
    reviewContext: () => ({
      kind: "generic",
      title: "Save issue",
      before: { values: { state: "Todo", description: "Steps\nTODO" } },
      after: { values: { description: "Steps\nDone" }, replaces: ["id", "patch"] },
    }),
  });
  const asked = await review(alice);
  expect(asked?.changes).toEqual([
    { key: "state", label: "State", format: "value", before: "Todo", after: "In Progress" },
    {
      key: "description",
      label: "Description",
      format: "text",
      before: "Steps\nTODO",
      after: "Steps\nDone",
    },
  ]);
  // The patch is what the description lines show; it isn't named again.
  expect(asked).not.toHaveProperty("otherFields");
  // The card's own rows say what each field changes from and to.
  expect(asked?.fields.find((field) => field.key === "state")?.preview).toBe("Todo → In Progress");
  // Bob's access to that Linear isn't known; nobody looking knows nothing.
  expect((await review(bob))?.changes).toBeUndefined();
  expect((await review(bob))?.fields.find((field) => field.key === "state")?.preview).toBe(
    "In Progress",
  );
  expect((await review())?.changes).toBeUndefined();
}, 180_000);

test("a draft's changed recipients show by address to the person who asked only", async () => {
  if (!shared) return;
  const { alice, bob, review } = await waitingApproval({
    serverId: "gmail",
    toolName: "update_draft",
    connectionId: crypto.randomUUID(),
    // Cc is left out, which removes it.
    arguments: { draftId: "d1", to: ["new@example.com", "Ann <ann@example.com>"], subject: "Plan" },
    reviewContext: () => ({
      kind: "gmail",
      title: "Update draft",
      before: {
        values: {
          to: ["ann@example.com", "old@example.com"],
          cc: ["secret@example.com"],
          attachments: ["a.pdf"],
          subject: "Plan",
        },
      },
      after: {
        values: {
          to: ["new@example.com", "ann@example.com"],
          cc: [],
          attachments: [],
          subject: "Plan",
        },
        replaces: ["draftId"],
      },
    }),
  });
  const row = async (key: string, viewer?: string) =>
    (await review(viewer))?.fields.find((field) => field.key === key);
  expect((await row("to", alice))?.preview).toBe("Added new@example.com\nRemoved old@example.com");
  expect(await row("cc", alice)).toEqual({
    path: "/cc",
    key: "cc",
    label: "Cc",
    preview: "Removed secret@example.com",
    truncated: false,
  });
  for (const viewer of [bob, undefined]) {
    expect((await row("to", viewer))?.preview).not.toMatch(/Added|Removed|old@/u);
    expect(await row("cc", viewer)).toBeUndefined();
    expect(JSON.stringify(await review(viewer))).not.toMatch(/old@|secret@/u);
  }
}, 180_000);

test("a removed address never pushes whom the action reaches off a full card", async () => {
  if (!shared) return;
  const plain = Object.fromEntries(
    Array.from({ length: 14 }, (_, index) => [`field${index}`, `value ${index}`]),
  );
  const { alice, review } = await waitingApproval({
    serverId: "tracker",
    toolName: "update_record",
    connectionId: crypto.randomUUID(),
    // The whole record is written without its watchers, which clears them.
    arguments: { ...plain, id: "r1", recipient: "ann@example.com" },
    reviewContext: () => ({
      kind: "generic",
      title: "Update record",
      before: { values: { field0: "old", watchers: ["bob@example.com"] } },
      after: { values: { watchers: null } },
    }),
  });
  const asked = (await review(alice))!;
  expect(asked.changes?.map((change) => change.key)).toContain("watchers");
  expect(asked.fields).toHaveLength(16);
  expect(asked.fields.find((field) => field.key === "recipient")?.preview).toBe("ann@example.com");
  expect(asked.moreFields).toBe(1);
  expect(approvableUnseen(asked)).toBe(false);
}, 180_000);

test("a guest removed from an event shows once, in the event's own rows", async () => {
  if (!shared) return;
  const { alice, review } = await waitingApproval({
    serverId: "google-calendar",
    toolName: "update_event",
    connectionId: crypto.randomUUID(),
    arguments: { eventId: "e1", removeAttendees: ["ann@example.com"] },
    reviewContext: () => ({
      kind: "generic",
      title: "Update event",
      event: { title: "Planning", when: "Mon 28 Dec 2026, 10:00–11:00", emails: "all" },
      before: { values: { guests: ["ann@example.com"] } },
      after: { values: { guests: [] }, replaces: ["eventId", "removeAttendees"] },
    }),
  });
  const fields = (await review(alice))!.fields;
  expect(fields.filter((field) => field.preview.includes("ann@example.com"))).toHaveLength(1);
}, 180_000);

test("a paired read's workspace settings show to the person they were read as", async () => {
  if (!shared) return;
  const { alice, bob, review } = await waitingApproval({
    serverId: "opengeni",
    toolName: "admin_action_call",
    connectionId: "session-mcp:opengeni:synthetic",
    approvalMode: "session_mcp",
    arguments: {
      id: "updateWorkspaceSettings",
      body: { memoryEnabled: false, sessionToolDefaults: { webSearch: "off" } },
    },
    reviewContext: (asker) => ({
      kind: "generic",
      title: "Change this workspace's settings?",
      targetFacts: [{ label: "Memory", value: "Changed" }],
      before: {
        values: { memoryEnabled: true, "sessionToolDefaults.webSearch": "on" },
        subjectId: asker,
      },
    }),
  });
  const asked = await review(alice);
  expect(asked?.changes?.map((change) => [change.label, change.before, change.after])).toEqual([
    ["Memory", "On", "Off"],
    ["Web search", "on", "off"],
  ]);
  expect(asked?.fields.map((field) => field.preview)).toEqual(["On → Off"]);
  // Settings have no record Bob's access can be checked against: he sees counts.
  const unseen = await review(bob);
  expect(unseen?.changes).toBeUndefined();
  expect(unseen?.fields.map((field) => field.preview)).toEqual(["Changed"]);
}, 180_000);

test("an app action says whether it may be approved from a notification", async () => {
  if (!shared) return;
  for (const [id, body, unseen] of [
    ["createSession", { initialMessage: "Hi", visibility: "workspace" }, true],
    ["createSession", { initialMessage: "Hi", mcpServers: [{ id: "x" }] }, false],
    ["forkSession", { visibility: "private" }, true],
    ["forkSession", { visibility: "workspace", workspaceSharedAcknowledged: true }, false],
    ["updateWorkspaceSettings", {}, false],
    ["cancelBillingSubscription", {}, false],
    ["deleteSession", {}, false],
  ] as const) {
    const { alice, review } = await waitingApproval({
      serverId: "opengeni",
      toolName: "admin_action_call",
      connectionId: "session-mcp:opengeni:synthetic",
      approvalMode: "session_mcp",
      arguments: { id, body },
      reviewContext: () => ({ kind: "generic", title: "Make this change in the app?" }),
    });
    const asked = (await review(alice))!;
    // `approveOnCard` holds it back in an app that doesn't read `knownHarmless`.
    const { knownHarmless = false, approveOnCard = false } = asked;
    expect([id, body, approvableUnseen(asked), knownHarmless, approveOnCard]).toEqual([
      id,
      body,
      unseen,
      unseen,
      !unseen,
    ]);
    // Its question is whole in the inbox, which offers Approve either way.
    expect(toolReviewReach(asked).complete).toBe(true);
  }
}, 180_000);

test("a tool is known by its server and name, for everyone who sees the approval", async () => {
  if (!shared) return;
  const gmail = "https://gmailmcp.googleapis.com";
  for (const [serverId, toolName, server, known] of [
    ["gmail", "create_label", gmail, true],
    // Another server may call anything that, and may be given any ID.
    ["gmail", "create_label", "https://mail.example.com", false],
    ["gmail", "create_label", undefined, false],
    ["gmail", "launch_campaign", gmail, false],
    // Opengeni's own server ID is reserved; its address isn't a known one.
    ["opengeni", "session_get", "http://localhost:8000", true],
    ["tracker", "session_get", "http://localhost:8000", false],
    ["opengeni", "create_label", gmail, false],
  ] as const) {
    const { alice, bob, review } = await waitingApproval({
      serverId,
      toolName,
      connectionId: crypto.randomUUID(),
      arguments: { name: "Receipts" },
      reviewContext: () => ({ kind: "generic", title: "Run", server }),
    });
    for (const viewer of [alice, bob, undefined])
      expect([serverId, toolName, server, (await review(viewer))?.knownHarmless]).toEqual([
        serverId,
        toolName,
        server,
        known ? true : undefined,
      ]);
  }
}, 180_000);

test("a paired read of a chat's draft stays with the person it was read as, though others see the chat", async () => {
  if (!shared) return;
  for (const source of ["paired_read", undefined] as const) {
    const { alice, bob, review } = await waitingApproval({
      serverId: "opengeni",
      toolName: "admin_action_call",
      connectionId: "session-mcp:opengeni:synthetic",
      approvalMode: "session_mcp",
      arguments: (sessionId) => ({
        id: "saveComposerDraft",
        pathParameters: { sessionId },
        body: { text: "New draft" },
      }),
      reviewContext: (asker) => ({
        kind: "generic",
        title: "Save draft?",
        before: {
          values: { text: "Alice's private draft" },
          subjectId: asker,
          ...(source ? { source } : {}),
        },
      }),
    });
    expect((await review(alice))?.changes?.map((change) => change.before)).toEqual([
      "Alice's private draft",
    ]);
    const other = await review(bob);
    expect(other).toBeDefined();
    if (source) {
      // Bob can read the chat, but the draft was read as Alice: no old value.
      expect(other?.changes).toBeUndefined();
      expect(JSON.stringify(other)).not.toContain("private draft");
    } else {
      // Values from the chat's own records follow Bob's access to the chat.
      expect(other?.changes?.map((change) => change.before)).toEqual(["Alice's private draft"]);
    }
  }
}, 180_000);

test("an approval saved before current values existed reads as it did", async () => {
  if (!shared) return;
  const { alice, review } = await waitingApproval({
    serverId: "linear",
    toolName: "save_issue",
    connectionId: crypto.randomUUID(),
    arguments: { id: "ABC-1", state: "In Progress" },
    reviewContext: () => ({ kind: "generic", title: "Save issue" }),
  });
  const asked = await review(alice);
  expect(asked).toBeDefined();
  expect(asked).not.toHaveProperty("changes");
  expect(asked).not.toHaveProperty("otherFields");
  expect(asked).not.toHaveProperty("changedSinceRequested");
  expect(asked?.fields.find((field) => field.key === "state")?.preview).toBe("In Progress");
}, 180_000);

test("whom a call reaches shows by name only to the person whose account it was read with", async () => {
  if (!shared) return;
  const { alice, bob, review } = await waitingApproval({
    serverId: "calendar",
    toolName: "delete_event",
    connectionId: crypto.randomUUID(),
    arguments: { eventId: "e1" },
    reviewContext: () => ({
      kind: "generic",
      title: "Delete event",
      affected: {
        facts: [
          { label: "Event", value: "Layoffs" },
          { label: "Guests", value: "ann@example.com", shared: "1 guest" },
        ],
        unread: ["Organizer"],
        sha256: "a".repeat(64),
      },
    }),
  });
  const rows = async (viewer?: string) =>
    (await review(viewer))?.fields.map((field) => `${field.label}: ${field.preview}`);
  expect(await rows(alice)).toEqual([
    "Event: Layoffs",
    "Guests: ann@example.com",
    "Organizer: Couldn't be loaded",
    "Event ID: e1",
  ]);
  // Bob, and a post without a viewer such as Slack's, learn only how many.
  for (const viewer of [bob, undefined]) {
    expect(await rows(viewer)).toEqual([
      "Guests: 1 guest",
      "Organizer: Couldn't be loaded",
      "Event ID: e1",
    ]);
    expect(JSON.stringify(await review(viewer))).not.toMatch(/Layoffs|ann@example/u);
  }
}, 180_000);

test("the inbox and a notification never approve a change of people, whoever looks", async () => {
  if (!shared) return;
  const plain = Object.fromEntries(
    Array.from({ length: 16 }, (_, index) => [`field${index}`, `value ${index}`]),
  );
  const call = (
    toolName: string,
    args: Record<string, unknown>,
    before?: Record<string, unknown>,
    after?: Record<string, unknown>,
  ) =>
    waitingApproval({
      serverId: "tracker",
      toolName,
      connectionId: crypto.randomUUID(),
      arguments: args,
      reviewContext: () => ({
        kind: "generic",
        title: "Run",
        ...(before ? { before: { values: before } } : {}),
        ...(after ? { after: { values: after } } : {}),
      }),
    });
  const held = [
    // Everyone is removed.
    await call("update_event", { id: "1", attendees: [] }, { attendees: ["bob@example.com"] }),
    // One is added, one removed.
    await call(
      "update_record",
      { id: "1", recipients: ["ann@example.com"] },
      { recipients: ["bob@example.com"] },
    ),
    // The recipient is the seventeenth field.
    await call("send_record", { ...plain, recipient: "ann@example.com" }),
  ];
  for (const { alice, bob, review } of held)
    for (const viewer of [alice, bob, undefined]) {
      const asked = (await review(viewer))!;
      expect(asked.approveOnCard).toBe(true);
      expect(toolReviewReach(asked).complete).toBe(false);
      expect(approvableUnseen(asked)).toBe(false);
    }
  // What is hidden from Bob doesn't show in the answer he gets either.
  const same = { id: "1", recipients: ["ann@example.com"] };
  const unchanged = await call("update_record", same, { recipients: ["ann@example.com"] });
  expect((await unchanged.review(unchanged.alice))?.approveOnCard).toBeUndefined();
  expect((await unchanged.review(unchanged.bob))?.approveOnCard).toBe(true);
  // An action without recipients is approved as before.
  const issue = await call("save_issue", { ...plain, title: "Fix login" }, { title: "Fix" });
  for (const viewer of [issue.alice, issue.bob, undefined]) {
    const asked = (await issue.review(viewer))!;
    expect(asked).not.toHaveProperty("approveOnCard");
    expect(toolReviewReach(asked).complete).toBe(true);
  }
}, 180_000);

test("a card leaves out idempotency keys where the workspace has decision cards", async () => {
  if (!shared) return;
  const args = { title: "Fix login", idempotencyKey: "k-1", header: { "Idempotency-Key": "k-2" } };
  const { alice, bob, scope, sessionId, approvalId, review } = await waitingApproval({
    serverId: "linear",
    toolName: "save_issue",
    connectionId: crypto.randomUUID(),
    arguments: args,
    reviewContext: () => ({ kind: "generic", title: "Save issue" }),
  });
  const everything = ["/title", "/idempotencyKey", "/header/Idempotency-Key"];
  const listed = async (viewer?: string) =>
    (await review(viewer))!.fields.map((field) => field.path);
  for (const viewer of [alice, bob, undefined]) expect(await listed(viewer)).toEqual(everything);
  await shared.admin`
    update workspaces set settings = settings || '{"decisionCardsEnabled": true}'::jsonb
    where id = ${scope.workspaceId}`;
  for (const viewer of [alice, bob, undefined]) expect(await listed(viewer)).toEqual(["/title"]);
  const asked = (await review(alice))!;
  expect(asked.detailsAvailable).toBe(true);
  const details = await getToolReviewDetailsPage(client.db, {
    ...scope,
    sessionId,
    approvalId,
    actionDigest: asked.actionDigest,
    path: "",
    offset: 0,
  });
  expect(details!.items.map((item) => item.path)).toEqual(["/title", "/idempotencyKey", "/header"]);
}, 180_000);

test("an email a call names only by its ID is named to everyone who can open the approval", async () => {
  if (!shared) return;
  const email = {
    id: "AAMk/m1==",
    title: "Roof offer",
    subtitle: "Kari <kari@example.com> · Mon 28 Dec 2026, 09:12 (UTC)",
    provenance: "provider_metadata",
  };
  const time = { text: "Mon 28 Dec 2026, 09:12 (UTC)", start: "2026-12-28T09:12:00.000Z" };
  const deleting = (toolName: string, context: Record<string, unknown>) =>
    waitingApproval({
      serverId: "outlook",
      toolName,
      connectionId: crypto.randomUUID(),
      arguments: { path: { "message-id": email.id } },
      reviewContext: () => ({
        kind: "api",
        title: "Delete message",
        server: "https://graph.microsoft.com",
        detailsOnly: ["/path/message-id"],
        ...context,
      }),
    });
  const read = { samples: [email], times: [time, { ...time, text: "Told nowhere" }] };
  const { alice, bob, review } = await deleting("me_deletemessages", read);
  for (const viewer of [alice, bob, undefined]) {
    const shown = await review(viewer);
    expect(shown?.samples).toEqual([email] as never);
    expect(shown?.fields).toEqual([]);
    // Only the moments the card's own words name.
    expect(shown?.times).toEqual([time]);
    expect(shown?.approveOnCard).toBeUndefined();
  }

  const failed = {
    samples: [{ ...email, title: "Couldn't read this email", subtitle: "Its ID is in Details." }],
    unreadSamples: [email.id],
  };
  // A draft reply may be approved from a notification, but not to an unknown email.
  for (const [context, unseen] of [
    [read, true],
    [failed, false],
  ] as const) {
    const reply = await deleting("me_messages_message_createreply", context);
    const shown = (await reply.review(reply.alice))!;
    expect(approvableUnseen(shown)).toBe(unseen);
    expect(shown.approveOnCard ?? false).toBe(!unseen);
    expect(shown.samples?.[0]?.unread).toBe(unseen ? undefined : "message");
    expect(shown.availableActions).toContain("approve");
  }
}, 180_000);
