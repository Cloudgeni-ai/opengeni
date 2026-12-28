import { expect, test } from "bun:test";
import { ACTION_CATALOG, appActionChangeKind, appActionNeedsCard } from "../src/app-actions";
import { APP_ACTIONS_APPROVABLE_UNSEEN } from "../src/approvable-unseen";
import { GITHUB_REST_WRITE_TOOL_NAMES } from "../src/github-built-in-tools";
import type { ToolActionReview } from "../src/tool-action-review";
import { toolReviewFields } from "../src/tool-review-presentation";
import { approvableUnseen, readsAsReachingNobody, toolReviewReach } from "../src/tool-review-reach";

/** The saved review of a call that waits for a person, as the server words it. */
const saved = (toolName: string, args: object, fields: Partial<ToolActionReview> = {}) =>
  ({
    version: 1,
    id: "call-1",
    status: "pending",
    title: "Run",
    toolName,
    effects: [],
    ...toolReviewFields(args, undefined, toolName),
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
    ...fields,
  }) as unknown as ToolActionReview;

test("a tool nobody here knows is approved on its card, however harmless it reads", () => {
  for (const toolName of [
    "launch_campaign",
    "transfer_funds",
    "delete_customer",
    "exec",
    "run_migration",
    "update_record",
    "me_messages_message_move",
    "call_change_operation",
    // Close to a known name, but not one.
    "Create_Draft",
    "acme_create_label",
    "constructor",
  ]) {
    const review = saved(toolName, { id: "1" });
    expect([toolName, approvableUnseen(review)]).toEqual([toolName, false]);
  }
  // Its name gives nothing away, so reading it was never enough.
  for (const toolName of ["launch_campaign", "transfer_funds", "delete_customer"])
    expect([toolName, readsAsReachingNobody(saved(toolName, { id: "1" }))]).toEqual([
      toolName,
      true,
    ]);
});

test("what others see and what removes something is approved on its card", () => {
  for (const toolName of [
    ...GITHUB_REST_WRITE_TOOL_NAMES,
    "save_issue",
    "save_comment",
    "decision_card",
    // They reach a colleague's shared chat too.
    "session_queue_message",
    "session_steer",
    "session_pause",
    "session_resume",
    "slack_open_dm",
    "delete_draft",
    "delete_label",
    "trash_message",
    "trash_thread",
    "me_deletemessages",
    "me_deletemailfolders",
  ])
    expect([toolName, approvableUnseen(saved(toolName, { id: "1" }))]).toEqual([toolName, false]);
});

test("ordinary work that reaches nobody keeps its button", () => {
  for (const [toolName, args] of [
    ["create_draft", { subject: "Plan", body: "Hi" }],
    ["create_label", { name: "Receipts" }],
    ["batch_modify_messages", { messageIds: ["m1", "m2"], removeLabelIds: ["INBOX"] }],
    ["modify_message", { messageId: "m1", addLabelIds: ["STARRED"] }],
    ["label_message", { messageId: "m1", labelIds: ["Label_1"] }],
    ["github_repository_attach", { repository: "acme/web" }],
    ["me_createmessages", { body: { subject: "Plan" } }],
    ["session_get", { sessionId: "s1", workspaceId: "w2" }],
    ["session_events", { sessionId: "s1", workspaceId: "w2" }],
    ["search_opengeni", { query: "plan" }],
    ["read_wiki_structure", { repoName: "acme/web" }],
  ] as const)
    expect([toolName, approvableUnseen(saved(toolName, args))]).toEqual([toolName, true]);
});

test("a known tool that names a person still opens its card", () => {
  for (const [toolName, args] of [
    ["create_draft", { to: ["kari@example.com"], subject: "Plan" }],
    ["create_event", { title: "Lunch", attendees: ["kari@example.com"] }],
  ] as const)
    expect([toolName, approvableUnseen(saved(toolName, args))]).toEqual([toolName, false]);
});

test("labels that move mail to Trash or Spam are a deletion", () => {
  const many = [...Array.from({ length: 60 }, (_, index) => `Label_${index}`), "TRASH"];
  for (const [toolName, args] of [
    ["batch_modify_messages", { messageIds: ["m1"], addLabelIds: ["TRASH"] }],
    ["batch_modify_messages", { messageIds: ["m1"], addLabelIds: ["Label_1", "SPAM"] }],
    // Too many labels to be listed: nobody can tell.
    ["batch_modify_messages", { messageIds: ["m1"], addLabelIds: many }],
    ["modify_thread", { threadId: "t1", addLabelIds: ["TRASH"] }],
    // Another server's own way to write them, one level down.
    ["modify_message", { messageId: "m1", modifications: [{ addLabelIds: ["TRASH"] }] }],
    ["modify_message", { messageId: "m1", labels: { add: ["TRASH"] } }],
    ["label_message", { messageId: "m1", labelIds: ["TRASH"] }],
  ] as const)
    expect([args, approvableUnseen(saved(toolName, args))]).toEqual([args, false]);
  // Taking mail out of Trash removes nothing.
  const back = { messageId: "m1", removeLabelIds: ["TRASH"] };
  expect(approvableUnseen(saved("modify_message", back))).toBe(true);
  // Which mail it is about needn't be listed.
  const ids = Array.from({ length: 200 }, (_, index) => `message-${index}`);
  const archive = { messageIds: ids, removeLabelIds: ["INBOX"] };
  expect(approvableUnseen(saved("batch_modify_messages", archive))).toBe(true);
});

test("an app action follows the server's word in a notification, never in the inbox", () => {
  const ask = (fields: Partial<ToolActionReview>) =>
    saved("admin_action_call", {}, { title: "Start a new chat?", fields: [], ...fields });
  expect(approvableUnseen(ask({}))).toBe(true);
  expect(approvableUnseen(ask({ approveOnCard: true }))).toBe(false);
  // A deletion never, also where the server is older and says nothing more.
  expect(approvableUnseen(ask({ changeKind: "delete" }))).toBe(false);
  expect(toolReviewReach(ask({ approveOnCard: true })).complete).toBe(true);
});

const needsCard = (id: string, body?: unknown) => appActionNeedsCard({ id, body });

test("only app actions known to be harmless can be approved unseen", () => {
  for (const id of [
    "updateSessionPin",
    "updateSessionArchive",
    "updateGoal",
    "refreshCodexUsage",
    // Reads.
    "getSession",
    "listEventPage",
  ])
    expect([id, needsCard(id)]).toEqual([id, false]);
  for (const id of [
    "deleteSession",
    "disconnectClaudeSubscriptionAccount",
    "fsDelete",
    "resetSiteSql",
    "cancelBillingSubscription",
    "createBillingPortalSession",
    "updateBillingAutoTopUp",
    "grantWorkspaceCredits",
    "claimClaudeSubscriptionAccountLimitReset",
    "createSessionShareLink",
    "updateSessionVisibility",
    "createOrganizationInvitation",
    "addWorkspaceMember",
    "grantSessionAdminAccess",
    "startConnectionOAuth",
    "updateWorkspaceSettings",
    "POST /v1/workspaces/:workspaceId/social/posts",
    // For everyone in the workspace or organization, and the question doesn't say what.
    "setWorkspaceInferenceState",
    "setWorkspacePauseTimer",
    "activateOrganizationClaudeSubscriptionAccount",
    "setOrganizationClaudeSubscriptionAccountAllocator",
    "setClaudeSubscriptionAccountAllocator",
    // It may be somebody's own computer.
    "swapActiveSandbox",
    // Not in the catalog, or not named.
    "launchCampaign",
    "constructor",
    "",
  ])
    expect([id, needsCard(id)]).toEqual([id, true]);
  expect(appActionNeedsCard(null)).toBe(true);
});

test("a new chat opens its card when it brings more than what starts it", () => {
  const usual = {
    initialMessage: "Fix the login",
    model: "m",
    reasoningEffort: "high",
    sandboxBackend: "selfhosted",
    targetSandboxId: "s1",
    visibility: "workspace",
    profile: { title: "Login" },
    goal: { text: "Fix it", successCriteria: "Done", mutationPolicy: "preserve_intent" },
  };
  expect(needsCard("createSession", usual)).toBe(false);
  expect(needsCard("createSession", { ...usual, goal: null })).toBe(false);
  for (const more of [
    { mcpServers: [{ id: "x" }] },
    { mcpApprovalPolicies: [] },
    { connectionAccounts: [] },
    { firstPartyMcpPermissions: ["workspace:admin"] },
    { vaultPolicy: {} },
    { resources: [] },
    { tools: [] },
    { agent: {} },
    { unattended: true },
    { usageLimitMicros: 1 },
    { somethingNew: true },
    { goal: { text: "Fix it", mutationPolicy: "autonomous_adaptation" } },
    { goal: { text: "Fix it", somethingNew: true } },
    { goal: "Fix it" },
  ])
    expect([more, needsCard("createSession", { ...usual, ...more })]).toEqual([more, true]);
  // A request that isn't an object can't be read.
  expect(needsCard("createSession", JSON.stringify(usual))).toBe(true);
  expect(needsCard("createSession", [])).toBe(true);
});

test("a copy of a chat opens its card unless it is private", () => {
  const fork = (visibility?: string, more = {}) =>
    needsCard("forkSession", { idempotencyKey: "k", visibility, ...more });
  expect(fork("private", { workspaceSharedAcknowledged: false })).toBe(false);
  expect(fork("workspace", { workspaceSharedAcknowledged: true })).toBe(true);
  expect([fork(), needsCard("forkSession"), fork("private", { rigId: "r1" })]).toEqual([
    true,
    true,
    true,
  ]);
});

test("a goal opens its card when it changes what the agent may do without asking", () => {
  const goal = { text: "Ship it", rationale: "Asked for", expectedObjectiveRevision: 1 };
  expect(needsCard("updateGoal", goal)).toBe(false);
  expect(needsCard("updateGoal", { status: "paused" })).toBe(false);
  expect(needsCard("updateGoal", { ...goal, mutationPolicy: "autonomous_adaptation" })).toBe(true);
  expect(needsCard("updateGoal", { ...goal, rootConstraints: [] })).toBe(true);
});

test("letting a tool run without asking opens the card; asking before it runs doesn't", () => {
  const tools = (body?: unknown) => needsCard("updateConnectorToolPermissions", body);
  const change = (permission: unknown, target = { target: "tools", toolNames: ["send_message"] }) =>
    tools({ connectionId: "c1", ...target, permission });
  expect([change("ask"), change("block")]).toEqual([false, false]);
  // Back to the default may be "without asking" too.
  expect([change("allow"), change(null), change(undefined), change("Ask ")]).toEqual([
    true,
    true,
    true,
    true,
  ]);
  const everyTool = { target: "default", toolNames: [] };
  expect([change("allow", everyTool), change("ask", everyTool)]).toEqual([true, false]);
  expect([tools(), tools("ask")]).toEqual([true, true]);
});

test("every listed app action exists, and none removes, spends, shares or gives access", () => {
  const listed = APP_ACTIONS_APPROVABLE_UNSEEN;
  const ids = new Set(ACTION_CATALOG.map((entry) => entry.id));
  expect(listed.filter((id) => !ids.has(id))).toEqual([]);
  expect(listed.filter((id) => appActionChangeKind({ id }) === "delete")).toEqual([]);
  expect(
    listed.filter((id) =>
      /billing|credit|allowance|price|topup|purchase|share|visibility|member|invit|grant|access|secret/i.test(
        id,
      ),
    ),
  ).toEqual([]);
});
