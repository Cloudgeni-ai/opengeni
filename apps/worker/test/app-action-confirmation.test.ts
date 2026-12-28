import { expect, test } from "bun:test";
import type { ConnectorActionPolicyHooks, ConnectorActionToolCall } from "@opengeni/runtime";

import {
  withAppActionApprovalTitle,
  withAppActionConfirmation,
  type AppActionAuthorityKind,
} from "../src/activities/agent-turn/app-action-confirmation";
import { prefixedMcpToolName } from "@opengeni/runtime";
import { SEEDANCE_2_5_MODEL_ID } from "@opengeni/contracts";
import { testSettings } from "@opengeni/testing/settings";

const APP_ACTION = prefixedMcpToolName("opengeni", "admin_action_call");

function recording() {
  const seen: { stage: string; call: ConnectorActionToolCall }[] = [];
  const policy: ConnectorActionPolicyHooks = {
    preview: async (call) => {
      seen.push({ stage: "preview", call });
      return { managed: false, decision: "unmanaged" } as never;
    },
    prepare: async (call) => {
      seen.push({ stage: "prepare", call });
      return { managed: false, decision: "unmanaged" } as never;
    },
    begin: async (call) => {
      seen.push({ stage: "begin", call });
      return { allowed: true, managed: false } as never;
    },
    complete: async () => undefined,
  };
  return { seen, policy };
}

function appCall(approvalId: string, args: unknown): ConnectorActionToolCall {
  return {
    approvalId,
    connectionId: "session-mcp:opengeni:hash",
    serverId: "opengeni",
    toolName: "admin_action_call",
    arguments: args,
    reviewContext: { kind: "generic", title: "Run an app action" },
    defaultDecision: "allow",
  };
}

const invite = {
  id: "createOrganizationInvitation",
  pathParameters: { organizationId: "org" },
  body: { email: "anna@example.com" },
};

function wrapped(kind: AppActionAuthorityKind) {
  const { seen, policy } = recording();
  let checks = 0;
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => {
      checks += 1;
      return { kind, subjectId: "user:anna" };
    },
  });
  return { seen, hooks, checks: () => checks };
}

test("a change without full access waits for the person, with a plain question", async () => {
  const { seen, hooks } = wrapped("confirm");
  await hooks.prepare(appCall("call-1", invite));
  expect(seen[0]!.call).toMatchObject({
    approvalMode: "session_mcp",
    defaultDecision: "ask",
    reviewContext: { kind: "generic", title: "Invite anna@example.com to your organization?" },
  });
});

test("a billing portal link waits for the person too: it can change the payment method or plan", async () => {
  const { seen, hooks } = wrapped("confirm");
  await hooks.prepare(appCall("call-1", { id: "createBillingPortalSession", body: {} }));
  expect(seen[0]!.call).toMatchObject({
    approvalMode: "session_mcp",
    defaultDecision: "ask",
    reviewContext: {
      title: "Open your billing page? It can change your payment method or plan.",
    },
  });
});

test("reads, full access, and whatever the API refuses run without a card", async () => {
  for (const [kind, args] of [
    ["confirm", { id: "getMyUsage" }],
    ["full_access", invite],
    // A read-only embed's change and a secret are refused whatever the
    // answer, so nobody is asked to allow them.
    ["read_only", invite],
    ["confirm", { id: "createApiKey", pathParameters: { workspaceId: "ws-1" } }],
    ["unavailable", invite],
    // An action that doesn't exist, or no action at all.
    ["confirm", { id: "deletePublishedFile", pathParameters: { workspaceId: "ws-1" } }],
    ["confirm", { id: "DELETE /v1/workspaces/:workspaceId/no-such-thing/:id" }],
    ["confirm", {}],
    // Opening a checkout charges nothing: the page itself asks.
    ["confirm", { id: "createBillingCheckout", body: { amountUsd: 20 } }],
    ["confirm", { id: "POST /v1/billing/subscription/checkout", body: {} }],
  ] as const) {
    const { seen, hooks } = wrapped(kind);
    await hooks.prepare({ ...appCall("call-1", args), approvalMode: "session_mcp" });
    expect(seen[0]!.call.defaultDecision).toBe("allow");
    expect(seen[0]!.call.approvalMode).toBeUndefined();
    expect(seen[0]!.call.reviewContext?.title).toBe("Run an app action");
  }
});

test("a call that runs without a card keeps no values the runtime read", async () => {
  const { seen, hooks } = wrapped("full_access");
  const call = { ...appCall("call-2", invite), approvalMode: "session_mcp" as const };
  call.reviewContext = {
    kind: "generic",
    title: "Run an app action",
    before: { values: { email: "old@example.com" } },
    after: { values: {}, replaces: ["id"] },
  };
  await hooks.prepare(call);
  expect(seen[0]!.call.reviewContext).toEqual({ kind: "generic", title: "Run an app action" });
});

test("one call keeps its first decision through preview, prepare and begin", async () => {
  const { seen, hooks, checks } = wrapped("confirm");
  const call = appCall("call-1", invite);
  await hooks.preview!(call);
  await hooks.prepare(call);
  await hooks.begin(call);
  expect(checks()).toBe(1);
  expect(seen.map((entry) => entry.call.defaultDecision)).toEqual(["ask", "ask", "ask"]);
});

test("every other tool passes through untouched", async () => {
  const { seen, hooks, checks } = wrapped("confirm");
  const other = { ...appCall("call-1", invite), serverId: "pm", toolName: "admin_action_call" };
  const search = { ...appCall("call-2", { query: "invite" }), toolName: "admin_actions_search" };
  await hooks.prepare(other);
  await hooks.prepare(search);
  expect(seen.map((entry) => entry.call)).toEqual([other, search]);
  expect(checks()).toBe(0);
});

test("the pending approval event carries the same plain question for every surface", () => {
  const chat = { workspaceId: "ws-1", sessionId: "chat-1" };
  const approval = {
    id: "call-1",
    name: prefixedMcpToolName("opengeni", "admin_action_call"),
    rawItem: { arguments: JSON.stringify(invite) },
    display: { toolName: "admin_action_call", title: "Run an app action" },
  };
  expect(withAppActionApprovalTitle(approval, chat)).toMatchObject({
    id: "call-1",
    display: {
      toolName: "admin_action_call",
      title: "Invite anna@example.com to your organization?",
    },
  });
  // Another server's tool of the same name keeps its own presentation.
  const other = { ...approval, name: prefixedMcpToolName("pm", "admin_action_call") };
  expect(withAppActionApprovalTitle(other, chat)).toBe(other);
});

test("turning on video paid with credits asks once, with the price on the card and the event", async () => {
  const settings = testSettings({
    environmentsEncryptionKey: Buffer.alloc(32, 7).toString("base64"),
    vercelAiGatewayApiKey: "gateway-key",
    billingMode: "stripe",
  });
  const turnOn = {
    id: "updateVideoGenerationPolicy",
    pathParameters: { workspaceId: "ws-1" },
    body: {
      expectedRevision: 7,
      fundingSource: "opengeni_credits",
      enabledModelIds: [SEEDANCE_2_5_MODEL_ID],
      defaultModelId: SEEDANCE_2_5_MODEL_ID,
    },
  };
  const title =
    "Let every chat in this workspace make videos? A 5-second 480p clip costs $0.78 (720p: $1.75) in Opengeni credits.";
  const { seen, policy } = recording();
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    settings,
    authority: async () => ({ kind: "confirm", subjectId: "user:bendik" }),
  });
  await hooks.prepare(appCall("call-video", turnOn));
  expect(seen[0]!.call).toMatchObject({ defaultDecision: "ask", reviewContext: { title } });
  const approval = {
    id: "call-video",
    name: prefixedMcpToolName("opengeni", "admin_action_call"),
    rawItem: { arguments: JSON.stringify(turnOn) },
    display: { toolName: "admin_action_call", title: "Run an app action" },
  };
  expect(
    withAppActionApprovalTitle(approval, { workspaceId: "ws-1", sessionId: "chat-1", settings }),
  ).toMatchObject({ display: { title } });
  // Turning it off has nothing to pay for.
  const off = { ...turnOn, body: { ...turnOn.body, enabledModelIds: [], defaultModelId: null } };
  await hooks.prepare(appCall("call-off", off));
  expect(seen[1]!.call).toMatchObject({
    reviewContext: { title: "Turn off video for every chat in this workspace?" },
  });
});

const removal = (connectionId: string) => ({
  id: "deleteConnection",
  pathParameters: { workspaceId: "ws-1", connectionId },
  body: { expectedVersion: 1 },
});

test("each parallel removal's card names its own connection, read by the server, and the event says the same", async () => {
  const { seen, policy } = recording();
  const looked: unknown[] = [];
  const found = {
    "c-gmail": { name: "Gmail", account: "bendik@cloudgeni.ai", added: "14 Oct 2026, 07:41 UTC" },
    "c-linear": { name: "Linear", account: "Bendik · Cloudgeni", added: "2 Oct 2026, 10:12 UTC" },
  } as const;
  const cards = new Map();
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => ({ kind: "confirm", subjectId: "user:bendik" }),
    targets: async (args, reader) => {
      looked.push(args);
      // Read as the person the live check found, never a shared guess.
      expect(reader).toEqual({ subjectId: "user:bendik" });
      const id = (args as { pathParameters: { connectionId: keyof typeof found } }).pathParameters
        .connectionId;
      const hit = found[id];
      return hit
        ? {
            connectionId: {
              kind: "connection",
              name: hit.name,
              account: hit.account,
              facts: [{ label: "Added", value: hit.added }],
            },
          }
        : { connectionId: { kind: "connection" } };
    },
    cards,
  });
  // The agent's own words in the call never reach the card.
  const spoofed = { ...removal("c-gmail"), title: "Remove an unused test connection?" };
  await Promise.all([
    hooks.prepare(appCall("call-1", spoofed)),
    hooks.prepare(appCall("call-2", removal("c-linear"))),
    hooks.prepare(appCall("call-3", removal("c-gone"))),
  ]);
  const byId = new Map(seen.map((entry) => [entry.call.approvalId, entry.call.reviewContext]));
  expect(byId.get("call-1")).toMatchObject({
    title: "Remove the Gmail connection for bendik@cloudgeni.ai?",
    targetFacts: [{ label: "Added", value: "14 Oct 2026, 07:41 UTC" }],
  });
  expect(byId.get("call-2")).toMatchObject({
    title: "Remove the Linear connection for Bendik · Cloudgeni?",
  });
  // Not there: says so, and names nothing.
  expect(byId.get("call-3")).toMatchObject({
    title: "Delete connection in this workspace?",
    targetFacts: [{ label: "Connection", value: "Not found. It may have been removed already." }],
  });
  // Looked up once per call, even across preparation and execution.
  await hooks.begin(appCall("call-1", spoofed));
  expect(looked).toHaveLength(3);
  const approval = {
    type: "tool_approval_item",
    rawItem: { callId: "call-1", name: prefixedMcpToolName("opengeni", "admin_action_call") },
    name: prefixedMcpToolName("opengeni", "admin_action_call"),
    arguments: JSON.stringify(spoofed),
  };
  expect(
    withAppActionApprovalTitle(approval, { workspaceId: "ws-1", sessionId: "chat-1", cards }),
  ).toMatchObject({
    display: { title: "Remove the Gmail connection for bendik@cloudgeni.ai?" },
    // Beside the display, which older clients parse strictly.
    targetFacts: [{ label: "Added", value: "14 Oct 2026, 07:41 UTC" }],
  });
  expect(
    (
      withAppActionApprovalTitle(approval, { workspaceId: "ws-1", sessionId: "chat-1", cards }) as {
        display: Record<string, unknown>;
      }
    ).display,
  ).not.toHaveProperty("facts");
});

test("without a person to read as, nothing is looked up and the card keeps its plain question", async () => {
  const { seen, policy } = recording();
  let looked = 0;
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => ({ kind: "confirm" }),
    targets: async () => {
      looked += 1;
      return { connectionId: { kind: "connection", name: "Gmail" } };
    },
  });
  await hooks.prepare(appCall("call-1", removal("c-gmail")));
  expect(looked).toBe(0);
  expect(seen[0]!.call).toMatchObject({
    reviewContext: { title: "Delete connection in this workspace?" },
  });
});

test("a failed lookup keeps the plain question; the card still asks", async () => {
  const { seen, policy } = recording();
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => ({ kind: "confirm", subjectId: "user:bendik" }),
    targets: async () => {
      throw new Error("database unavailable");
    },
  });
  await hooks.prepare(appCall("call-1", removal("c-gmail")));
  expect(seen[0]!.call).toMatchObject({
    defaultDecision: "ask",
    reviewContext: { title: "Delete connection in this workspace?" },
  });
  expect(seen[0]!.call.reviewContext).not.toHaveProperty("targetFacts");
});

test("a resumed attempt asks with the words first saved, without reading the targets again", async () => {
  const { seen, policy } = recording();
  let looked = 0;
  const cards = new Map();
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => ({ kind: "confirm", subjectId: "user:bendik" }),
    targets: async () => {
      looked += 1;
      // Renamed since, or a lookup that timed out this time.
      return { connectionId: { kind: "connection", name: "Renamed" } };
    },
    saved: async (approvalId) =>
      approvalId === "call-1"
        ? {
            title: "Remove the Gmail connection for bendik@cloudgeni.ai?",
            targetFacts: [{ label: "Added", value: "14 Oct 2026, 07:41 UTC" }],
          }
        : undefined,
    cards,
  });
  await hooks.prepare(appCall("call-1", removal("c-gmail")));
  expect(looked).toBe(0);
  expect(seen[0]!.call.reviewContext).toMatchObject({
    title: "Remove the Gmail connection for bendik@cloudgeni.ai?",
    targetFacts: [{ label: "Added", value: "14 Oct 2026, 07:41 UTC" }],
  });
  expect(cards.get("call-1")).toMatchObject({
    title: "Remove the Gmail connection for bendik@cloudgeni.ai?",
  });
  // A call never saved before is read as usual.
  await hooks.prepare(appCall("call-2", removal("c-other")));
  expect(looked).toBe(1);
});

test("hooks running at once for one call share one decision and one lookup", async () => {
  const { seen, policy } = recording();
  let looked = 0;
  let checks = 0;
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => {
      checks += 1;
      return { kind: "confirm", subjectId: "user:bendik" };
    },
    targets: async () => {
      looked += 1;
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { connectionId: { kind: "connection", name: `Gmail ${looked}` } };
    },
  });
  await Promise.all([
    hooks.prepare(appCall("call-1", removal("c-gmail"))),
    hooks.begin(appCall("call-1", removal("c-gmail"))),
  ]);
  expect([checks, looked]).toEqual([1, 1]);
  expect(new Set(seen.map((entry) => entry.call.reviewContext?.title))).toEqual(
    new Set(["Remove the Gmail 1 connection?"]),
  );
});

test("a card's title fits the saved review's 256 characters", async () => {
  const { seen, policy } = recording();
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => ({ kind: "confirm", subjectId: "user:bendik" }),
    targets: async () => ({
      workspaceId: { kind: "workspace", name: "W".repeat(80) },
      connectionId: { kind: "connection", name: "N".repeat(80), account: "A".repeat(80) },
    }),
  });
  await hooks.prepare(
    appCall("call-1", {
      id: "deleteConnection",
      pathParameters: { workspaceId: "ws-2", connectionId: "c-1" },
    }),
  );
  expect(seen[0]!.call.reviewContext!.title!.length).toBeLessThanOrEqual(256);
});

test("a cut title never splits an emoji, and a card without facts keeps no old ones", async () => {
  const { seen, policy } = recording();
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => ({ kind: "confirm", subjectId: "user:bendik" }),
    targets: async () => ({
      workspaceId: { kind: "workspace", name: `${"W".repeat(77)}😀😀😀` },
      connectionId: {
        kind: "connection",
        name: `${"N".repeat(77)}😀😀😀`,
        account: "😀".repeat(80),
      },
    }),
  });
  const call = appCall("call-1", {
    id: "deleteConnection",
    pathParameters: { workspaceId: "ws-2", connectionId: "c-1" },
  });
  await hooks.prepare({
    ...call,
    reviewContext: { kind: "generic", title: "x", targetFacts: [{ label: "Old", value: "fact" }] },
  });
  const title = seen[0]!.call.reviewContext!.title!;
  expect(title.length).toBeLessThanOrEqual(256);
  expect(JSON.parse(JSON.stringify(title))).toBe(title);
  expect(title).not.toMatch(/[\ud800-\udbff]…$/u);
  expect(Buffer.from(title, "utf8").toString("utf8")).toBe(title);
  expect(seen[0]!.call.reviewContext).not.toHaveProperty("targetFacts");
});

test("an agent update's card says what changes and saves the values it changes from", async () => {
  const { seen, policy } = recording();
  const cards = new Map();
  const instructions = "Build Opengeni.\n\n## Principles\n- Never break production.";
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => ({ kind: "confirm", subjectId: "user:bendik" }),
    targets: async () => ({
      agentId: {
        kind: "agent",
        name: "Engineer",
        facts: [{ label: "Created", value: "3 Dec 2026" }],
        current: {
          values: { name: "Engineer", instructions, memoryEnabled: false },
          revision: "3",
        },
      },
    }),
    cards,
  });
  await hooks.prepare(
    appCall("call-1", {
      id: "updateAgent",
      pathParameters: { workspaceId: "ws-1", agentId: "2fee105a-c49b-410f-b85b-8f793d00bf54" },
      body: {
        expectedVersion: 3,
        instructions: `${instructions}\n- Fix what is broken, not the symptom.`,
      },
    }),
  );
  const context = seen[0]!.call.reviewContext!;
  expect(context.title).toBe("Update agent “Engineer”?");
  // No lone "Created": the card says how the instructions change.
  expect(context.targetFacts).toEqual([{ label: "Instructions", value: "+1 line" }]);
  // Only what the call sets, never the rest of the agent.
  // Read as the person the chat acts for, who sees it again as it was.
  expect(context.before).toEqual({
    values: { instructions },
    revision: "3",
    subjectId: "user:bendik",
  });
  // A resumed attempt asks with the same saved card, values included.
  expect(cards.get("call-1")).toMatchObject({ before: { revision: "3" } });
});

test("values the runtime's paired read found join the card once, as read for the person", async () => {
  const { seen, policy } = recording();
  const cards = new Map();
  let lookups = 0;
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => ({ kind: "confirm", subjectId: "user:bendik" }),
    // The workspace's own records hold no current values for its settings.
    targets: async () => {
      lookups += 1;
      return {};
    },
    cards,
  });
  const args = { id: "updateWorkspaceSettings", body: { memoryEnabled: false } };
  // Preview words the card before the runtime reads anything.
  await hooks.preview!(appCall("call-9", args));
  const read = appCall("call-9", args);
  // The runtime's read can't claim whom it was read as.
  read.reviewContext = {
    kind: "generic",
    before: { values: { memoryEnabled: true }, subjectId: "user:someone-else" },
  };
  await hooks.prepare(read);
  const context = seen.find((entry) => entry.stage === "prepare")!.call.reviewContext!;
  // Marked as a paired read: only the person it was read as ever sees it.
  expect(context.before).toEqual({
    values: { memoryEnabled: true },
    subjectId: "user:bendik",
    source: "paired_read",
  });
  expect(context.targetFacts).toEqual([{ label: "Memory", value: "Changed" }]);
  expect(cards.get("call-9")).toMatchObject({ before: { values: { memoryEnabled: true } } });
  // Begin keeps the same card; nothing is looked up again.
  await hooks.begin(appCall("call-9", args));
  const begun = seen.find((entry) => entry.stage === "begin")!.call.reviewContext!;
  expect(begun.before).toEqual(context.before);
  expect(lookups).toBe(1);
});

test("values a card already read from the server's records aren't replaced by another read", async () => {
  const { seen, policy } = recording();
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => ({ kind: "confirm", subjectId: "user:bendik" }),
    targets: async () => ({
      agentId: { kind: "agent", name: "Engineer", current: { values: { name: "Engineer" } } },
    }),
  });
  const args = {
    id: "updateAgent",
    pathParameters: { workspaceId: "ws-1", agentId: "2fee105a-c49b-410f-b85b-8f793d00bf54" },
    body: { name: "Builder" },
  };
  const call = appCall("call-10", args);
  call.reviewContext = { kind: "generic", before: { values: { name: "Spoofed" } } };
  await hooks.prepare(call);
  expect(seen[0]!.call.reviewContext!.before).toEqual({
    values: { name: "Engineer" },
    subjectId: "user:bendik",
  });
});

const UNMANAGED = { managed: false, decision: "unmanaged" } as never;

/** A chat with full access in workspace "ws-1" only. */
function inWorkspace(
  options: {
    canConfirm?: boolean;
    interactive?: () => Promise<boolean>;
    targets?: object;
    holds?: () => Promise<boolean>;
  } = {},
) {
  const { seen, policy } = recording();
  const cards = new Map();
  let checks = 0;
  const hooks = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => {
      checks += 1;
      return {
        kind: "workspace_access",
        subjectId: "user:anna",
        canConfirm: options.canConfirm ?? true,
      };
    },
    interactive: options.interactive ?? (async () => true),
    targets: async () => (options.targets ?? {}) as never,
    ...(options.holds ? { holds: options.holds } : {}),
    cards,
  });
  return { seen, hooks, cards, checks: () => checks };
}

const sessionTool = (toolName: string, args: unknown): ConnectorActionToolCall => ({
  ...appCall("call-1", args),
  toolName,
});

test("full access in the workspace: what stays there runs without a card, the rest asks", async () => {
  for (const [asks, args] of [
    [false, { id: "createSession", body: { initialMessage: "Hello" } }],
    [false, { id: "updateSessionGoal", pathParameters: { sessionId: "chat-2" }, body: {} }],
    [false, { id: "getMyUsage" }],
    [false, { id: "deletePublishedFile" }],
    [true, invite],
    [true, { id: "createSession", pathParameters: { workspaceId: "ws-2" }, body: {} }],
    [true, { id: "getSession", pathParameters: { workspaceId: "ws-2", sessionId: "chat-9" } }],
    [true, { id: "addWorkspaceMember", body: {} }],
    [true, { id: "createApiKey", body: { name: "key" } }],
    [true, { id: "deleteWorkspace" }],
    [true, { id: "grantSessionAdminAccess", pathParameters: { sessionId: "chat-1" } }],
    [true, { id: "grantSessionWorkspaceAccess", pathParameters: { sessionId: "chat-2" } }],
  ] as const) {
    const { seen, hooks } = inWorkspace({ holds: async () => true });
    await hooks.prepare(appCall("call-1", args));
    expect([args.id, seen[0]!.call.defaultDecision]).toEqual([args.id, asks ? "ask" : "allow"]);
    expect(seen[0]!.call.approvalMode).toBe(asks ? "session_mcp" : undefined);
  }
});

test("full access in the workspace: a record asks unless it is the workspace's own", async () => {
  const change = { id: "updateRig", pathParameters: { rigId: "rig-1" }, body: { name: "x" } };
  for (const [decision, holds] of [
    ["allow", async () => true],
    ["ask", async () => false],
    ["ask", () => Promise.reject(new Error("down"))],
    ["ask", undefined],
  ] as const) {
    const { seen, hooks } = inWorkspace(holds ? { holds } : {});
    await hooks.prepare(appCall("call-1", change));
    expect(seen[0]!.call.defaultDecision).toBe(decision);
  }
});

test("full access in the workspace: the card says that a secret will be visible, whatever it reads", async () => {
  const { seen, hooks } = inWorkspace();
  const call = appCall("call-1", { id: "createApiKey", body: { name: "key" } });
  await hooks.preview!(call);
  await hooks.prepare({
    ...call,
    reviewContext: { kind: "generic", before: { values: { name: "old" } } },
  });
  for (const entry of seen)
    expect(entry.call.reviewContext!.targetFacts![0]).toEqual({
      label: "Secret",
      value: "It will be visible in this chat.",
    });
});

test("full access in the workspace: Opengeni's own tools ask for another workspace, and name it", async () => {
  const targets = {
    workspaceId: { kind: "workspace", name: "Sales" },
    sessionId: { kind: "chat", name: "Weekly report" },
  };
  const { seen, hooks, cards } = inWorkspace({ targets });
  const read = sessionTool("session_get", { sessionId: "chat-9", workspaceId: "ws-2" });
  await hooks.prepare(read);
  const title = seen[0]!.call.reviewContext!.title!;
  expect(seen[0]!.call).toMatchObject({ approvalMode: "session_mcp", defaultDecision: "ask" });
  expect(title).toContain("“Weekly report”");
  expect(title).toContain("workspace “Sales”");
  // The pending event asks the same question, though it isn't an app action.
  const name = prefixedMcpToolName("opengeni", "session_get");
  const approval = { name, rawItem: { callId: "call-1", name } };
  const chat = { workspaceId: "ws-1", sessionId: "chat-1" };
  expect(withAppActionApprovalTitle(approval, { ...chat, cards })).toMatchObject({
    display: { title },
  });
  expect(withAppActionApprovalTitle(approval, chat)).toBe(approval);

  // In this workspace nothing is asked or saved, and nothing is checked live.
  const here = inWorkspace();
  for (const args of [{ sessionId: "chat-2" }, { sessionId: "chat-2", workspaceId: "ws-1" }]) {
    const call = sessionTool("session_queue_message", args);
    expect(await here.hooks.preview!(call)).toEqual(UNMANAGED);
    expect(await here.hooks.prepare(call)).toEqual(UNMANAGED);
    expect(await here.hooks.begin(call)).toEqual({ allowed: true, managed: false });
  }
  expect(here.seen).toEqual([]);
  expect(here.checks()).toBe(0);
});

test("full access in the workspace: ids the question names wait in Details", async () => {
  const targets = {
    workspaceId: { kind: "workspace", name: "Sales" },
    sessionId: { kind: "chat", name: "Weekly report" },
  };
  const read = sessionTool("session_get", { sessionId: "chat-9", workspaceId: "ws-2" });
  const card = async (found: object) => {
    const { seen, hooks, cards } = inWorkspace({ targets: found });
    await hooks.prepare(read);
    return { context: seen[0]!.call.reviewContext!, saved: cards.get("call-1") };
  };
  const named = await card(targets);
  expect(named.context.detailsOnly).toEqual(["/sessionId", "/workspaceId"]);
  // What couldn't be read stays on the card.
  expect((await card({ workspaceId: targets.workspaceId })).context.detailsOnly).toEqual([
    "/workspaceId",
  ]);
  expect((await card({})).context).not.toHaveProperty("detailsOnly");
  // So does one whose name was too long to quote whole.
  const long = await card({ ...targets, sessionId: { kind: "chat", name: "Report ".repeat(28) } });
  expect(long.context.title).toContain("…”");
  expect(long.context.detailsOnly).toEqual(["/workspaceId"]);
  // So does every id when the title itself had to be cut.
  const emoji = "🙂".repeat(80);
  const cut = await card({
    workspaceId: { kind: "workspace", name: emoji },
    sessionId: { kind: "chat", name: emoji },
  });
  expect(cut.context.title).toEndWith("…");
  expect(cut.context).not.toHaveProperty("detailsOnly");

  // A later attempt asks with the card first saved, and leaves out the same.
  const { seen, policy } = recording();
  const resumed = withAppActionConfirmation(policy, {
    workspaceId: "ws-1",
    sessionId: "chat-1",
    authority: async () => ({
      kind: "workspace_access",
      subjectId: "user:anna",
      canConfirm: true,
    }),
    interactive: async () => true,
    saved: async () => ({
      title: named.context.title!,
      targetFacts: [],
      detailsOnly: named.context.detailsOnly!,
    }),
  });
  await resumed.prepare(read);
  expect(seen[0]!.call.reviewContext).toEqual(named.context);
});

test("only full access in the workspace asks for Opengeni's own tools", async () => {
  const elsewhere = sessionTool("session_get", { sessionId: "c", workspaceId: "ws-2" });
  // Everywhere: they run. Without full access: the API refuses, as today.
  for (const kind of ["full_access", "confirm", "read_only", "unavailable"] as const) {
    const { seen, hooks } = wrapped(kind);
    expect(await hooks.prepare(elsewhere)).toEqual(UNMANAGED);
    expect(await hooks.begin(elsewhere)).toEqual({ allowed: true, managed: false });
    expect(seen).toEqual([]);
  }
  // Nobody can answer here: the API refuses, and nothing is saved.
  const alone = inWorkspace({ interactive: async () => false });
  expect(await alone.hooks.prepare(elsewhere)).toEqual(UNMANAGED);
  expect(alone.seen).toEqual([]);
});

test("the runtime hears that calls of session tools may ask, in every chat", () => {
  // Access can be given in the middle of a turn, so this never depends on it.
  const asks = wrapped("confirm").hooks.asksForSomeCalls!;
  for (const tool of ["sessions_list", "session_get", "session_steer", "decision_card"])
    expect([tool, asks("opengeni", tool)]).toEqual([tool, true]);
  // Another server's tool of the same name, and Opengeni's other tools.
  expect(asks("chat", "session_get")).toBe(false);
  expect(asks("opengeni", "files_list")).toBe(false);
});

test("a session tool's call that was asked about settles its request, whatever the access is now", async () => {
  const elsewhere = sessionTool("session_get", { sessionId: "c", workspaceId: "ws-2" });
  const settling = (saved: (approvalId: string, toolName: string) => Promise<never>) => {
    const { seen, policy } = recording();
    const hooks = withAppActionConfirmation(policy, {
      workspaceId: "ws-1",
      sessionId: "chat-1",
      authority: async () => ({ kind: "unavailable", subjectId: "user:anna" }),
      saved,
    });
    return { seen, hooks };
  };
  const looked: string[][] = [];
  const asked = settling(async (...key) => {
    looked.push(key);
    return { title: "Read it?" } as never;
  });
  await asked.hooks.begin(elsewhere);
  expect(asked.seen.map((entry) => entry.stage)).toEqual(["begin"]);
  expect(looked).toContainEqual(["call-1", "session_get"]);
  // Unknown whether it was asked about: the ledger, which knows, decides.
  const unknown = settling(() => Promise.reject(new Error("no database")));
  await unknown.hooks.begin(elsewhere);
  expect(unknown.seen).toHaveLength(1);
  const never = settling(async () => undefined as never);
  await never.hooks.begin(elsewhere);
  expect(never.seen).toEqual([]);
});

test("full access in the workspace: no card where nobody can answer, and one when that is unknown", async () => {
  for (const [options, decision] of [
    [{ canConfirm: false }, "allow"],
    [{ interactive: async () => false }, "allow"],
    [{ interactive: async () => Promise.reject(new Error("no database")) }, "ask"],
  ] as const) {
    const { seen, hooks } = inWorkspace(options);
    await hooks.prepare(appCall("call-1", invite));
    expect(seen[0]!.call.defaultDecision).toBe(decision);
  }
});

test("values read for another card never ask on their own", async () => {
  const { seen, hooks } = inWorkspace();
  const read = { id: "getSession", pathParameters: { workspaceId: "ws-2", sessionId: "chat-9" } };
  await hooks.prepare(appCall("call-1:current-values", read));
  expect(seen[0]!.call.defaultDecision).toBe("allow");
});

test("a card says that full access here would let the change run, and only then", async () => {
  const card = async (
    args: unknown,
    options: { holds?: () => Promise<boolean>; newChatsGetAccess?: () => Promise<boolean> } = {},
  ) => {
    const { seen, policy } = recording();
    const cards = new Map();
    const chat = { workspaceId: "ws-1", sessionId: "chat-1", cards };
    const hooks = withAppActionConfirmation(policy, {
      ...chat,
      authority: async () => ({ kind: "confirm", subjectId: "user:anna" }),
      ...options,
    });
    await hooks.prepare(appCall("call-1", args));
    expect(seen[0]!.call.defaultDecision).toBe("ask");
    const approval = withAppActionApprovalTitle(
      { id: "call-1", name: APP_ACTION, arguments: args },
      chat,
    ) as { coveredByWorkspaceAccess?: true };
    return { covered: approval.coveredByWorkspaceAccess, facts: cards.get("call-1").targetFacts };
  };
  const newChat = { id: "createSession", body: { initialMessage: "Hello" } };
  const yes = async () => true;
  expect((await card(newChat, { holds: yes })).covered).toBe(true);
  // More than this chat has, unknown, or further than the workspace.
  expect((await card(newChat, { holds: async () => false })).covered).toBeUndefined();
  expect((await card(newChat)).covered).toBeUndefined();
  expect((await card(invite, { holds: yes })).covered).toBeUndefined();
  expect(
    (await card({ ...newChat, pathParameters: { workspaceId: "ws-2" } }, { holds: yes })).covered,
  ).toBeUndefined();
  expect(
    (await card({ id: "addWorkspaceMember", body: {} }, { holds: yes })).covered,
  ).toBeUndefined();

  // A chat that starts with the person's choice for new chats says so.
  const says = { label: "Access", value: "The new chat gets full access in its workspace." };
  expect((await card(newChat, { newChatsGetAccess: yes })).facts).toContainEqual(says);
  const fork = { id: "forkSession", pathParameters: { sessionId: "chat-2" }, body: {} };
  expect((await card(fork, { newChatsGetAccess: yes })).facts).toContainEqual(says);
  expect((await card(newChat, { newChatsGetAccess: async () => false })).facts).not.toContainEqual(
    says,
  );
});
