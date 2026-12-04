import { expect, test } from "bun:test";
import {
  APP_ACTION_UNPAIRED_UPDATES,
  appActionCurrentValueReadPlan,
  sidebarLayoutLines,
} from "../src/app-action-current-values";
import { appActionTargetFacts } from "../src/app-actions";
import { ToolReviewContext } from "../src/tool-action-review";
import {
  toolReviewChangedSinceRequested,
  toolReviewChanges,
  toolReviewOtherFields,
} from "../src/tool-review-changes";
import {
  applyLinearContentPatch,
  GMAIL_UPDATE_DRAFT_READ,
  GOOGLE_CALENDAR_UPDATE_EVENT_READ,
  knownToolReviewCurrentValueRead,
  parseToolReviewCurrentValueRead,
  toolResultJson,
  toolReviewCurrentValues,
  toolReviewReadPlan,
  withoutSecrets,
} from "../src/tool-review-current-values";

const here = { workspaceId: "ws-1", sessionId: "chat-1" };
const ok = (body: unknown) => ({ status: 200, body });

/** Plan, read and compare, as the approval does. */
function review(args: Record<string, unknown>, answer: unknown) {
  const plan = appActionCurrentValueReadPlan(args);
  if (!plan) throw new Error("no plan");
  const read = toolReviewCurrentValues(plan, answer);
  const body = args.body;
  return {
    plan,
    read,
    changes: read ? toolReviewChanges(body, read.before, read.after) : [],
    otherFields: toolReviewOtherFields(body, read?.before, read?.after),
  };
}

test("workspace settings read the workspace's settings, merging the patch keys", () => {
  const args = {
    id: "updateWorkspaceSettings",
    body: { memoryEnabled: false, sessionToolDefaults: { webSearch: "off" } },
  };
  const { plan, changes } = review(
    args,
    ok({
      id: "ws-1",
      name: "Acme",
      settings: {
        memoryEnabled: true,
        sessionToolDefaults: { webSearch: "on", codeRun: "on" },
      },
    }),
  );
  expect(plan.tool).toBe("admin_action_call");
  // The chat's workspace is the update's too: left out, as the call left it.
  expect(plan.arguments).toEqual({ id: "getWorkspace" });
  expect(changes.find((change) => change.key === "memoryEnabled")).toMatchObject({
    label: "Memory",
    before: "On",
    after: "Off",
  });
  // A patch merged one level down: each key it sets on its own, so even a
  // reader from before `after` existed compares it right; the key it leaves
  // alone isn't shown.
  expect(changes.find((change) => change.key === "sessionToolDefaults.webSearch")).toMatchObject({
    before: "on",
    after: "off",
  });
  expect(changes.some((change) => change.key.includes("codeRun"))).toBe(false);
  expect(changes).toHaveLength(2);
});

test("a merged settings object isn't called replaced", () => {
  const args = {
    id: "updateWorkspaceSettings",
    body: { memoryEnabled: false, sessionToolDefaults: { inheritConnectedMcpServers: false } },
  };
  const { read, changes, otherFields } = review(
    args,
    ok({
      settings: { memoryEnabled: true, sessionToolDefaults: { inheritConnectedMcpServers: true } },
    }),
  );
  expect(read?.after).toEqual({ values: {}, merges: ["sessionToolDefaults"] });
  expect(changes.map((change) => [change.label, change.before, change.after])).toEqual([
    ["Memory", "On", "Off"],
    ["Use connected tools automatically", "Yes", "No"],
  ]);
  // Merged key by key, so what it leaves alone stays: nothing else to name.
  expect(otherFields).toEqual([]);
  // Saved approvals take it.
  expect(ToolReviewContext.safeParse({ kind: "generic", ...read }).success).toBe(true);
});

test("sidebar options read as they are in effect, only those the change sets", () => {
  const { changes } = review(
    {
      id: "updateSidebarLayout",
      body: { scope: "personal", changes: [{ op: "options", appsPlacement: "section" }] },
    },
    ok({
      items: [],
      hidden: [],
      personal: { available: true, revision: 0, customized: false },
      workspace: { revision: 0, canEdit: false },
      options: { appsPlacement: "sessions", sessionsShowApps: true, hiddenNavEntries: [] },
    }),
  );
  expect(changes).toEqual([
    {
      key: "navigation",
      label: "Navigation",
      format: "list",
      before: "Apps: In Sessions",
      after: "Apps: Own section",
    },
  ]);
});

test("current values stay within one budget per approval", () => {
  const big = "x".repeat(60_000);
  const sent = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, "new"]));
  const plan = toolReviewReadPlan(
    { tool: "get", arguments: { id: { from: "id" } } },
    { id: "1", ...sent },
  )!;
  const record = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`f${i}`, big]));
  const read = toolReviewCurrentValues(plan, record)!;
  expect(JSON.stringify(read).length).toBeLessThan(530_000);
  expect(Object.keys(read.before.values).length).toBeGreaterThan(5);
});

test("a read that fails, is cut short or isn't a record gives nothing", () => {
  const plan = appActionCurrentValueReadPlan({
    id: "updateWorkspaceSettings",
    body: { memoryEnabled: false },
  })!;
  const failed = { status: 403, body: { error: "forbidden" } };
  expect(toolReviewCurrentValues(plan, failed)).toBe(undefined);
  const cut = {
    status: 200,
    truncated: true,
    body: { settings: { memoryEnabled: true } },
  };
  expect(toolReviewCurrentValues(plan, cut)).toBe(undefined);
  expect(toolReviewCurrentValues(plan, ok("text"))).toBe(undefined);
});

test("only updates are read, and not twice", () => {
  expect(appActionCurrentValueReadPlan({ id: "createAgent", body: { name: "A" } })).toBe(undefined);
  expect(appActionCurrentValueReadPlan({ id: "getWorkspace" })).toBe(undefined);
  const empty = { id: "updateWorkspaceSettings", body: {} };
  expect(appActionCurrentValueReadPlan(empty)).toBe(undefined);
  // Read from Opengeni's own records already when the card is worded.
  const ids = { agentId: "a", templateId: "t", taskId: "s", connectionId: "c" };
  for (const id of APP_ACTION_UNPAIRED_UPDATES)
    expect(
      appActionCurrentValueReadPlan({
        id,
        body: { name: "x" },
        pathParameters: ids,
      }),
    ).toBe(undefined);
});

const personalSidebar = {
  items: [
    {
      id: "g1",
      type: "group",
      label: "Engineering",
      items: [{ id: "a1", type: "app", label: "Board" }],
    },
    { id: "pinned-apps", type: "live_list", list: "pinned_apps" },
  ],
  hidden: [
    {
      parentId: null,
      item: { id: "l1", type: "link", label: "Docs", url: "https://x.y" },
    },
  ],
  personal: {
    available: true,
    revision: 4,
    customized: true,
    options: { appsPlacement: "sessions" },
  },
  workspace: { revision: 9, canEdit: false },
};

test("the personal sidebar reads as lines before and after its changes", () => {
  const args = {
    id: "updateSidebarLayout",
    body: {
      scope: "personal",
      expectedRevision: 4,
      changes: [
        { op: "remove", itemId: "a1" },
        { op: "show", itemId: "l1" },
        { op: "add", item: { type: "group", label: "Ops", items: [] } },
        { op: "options", appsPlacement: "section" },
      ],
    },
  };
  const { read, changes, otherFields } = review(args, ok(personalSidebar));
  expect(read?.before.revision).toBe("4");
  expect(changes.map((change) => change.key)).toEqual(["layout", "navigation"]);
  expect(changes[0]).toMatchObject({
    label: "Sidebar",
    format: "list",
    before: "Engineering\nEngineering › Board\nPinned apps",
    after: "Engineering\nPinned apps\nDocs\nOps",
  });
  expect(changes[1]!.before).toContain("Apps: In Sessions");
  expect(changes[1]!.after).toContain("Apps: Own section");
  // The list of changes is what the lines show; it isn't named again.
  expect(otherFields).toEqual([]);
  expect(toolReviewChangedSinceRequested(args.body, read?.before)).toBe(false);
});

test("the workspace sidebar reads the default; a stale revision says so", () => {
  const args = {
    id: "updateSidebarLayout",
    body: {
      scope: "workspace",
      expectedRevision: 2,
      changes: [{ op: "update", itemId: "g1", label: "Eng" }],
    },
  };
  const { read, changes } = review(
    args,
    ok({
      items: [],
      hidden: [],
      personal: { available: true, revision: 0, customized: false },
      workspace: {
        revision: 3,
        canEdit: true,
        items: [{ id: "g1", type: "group", label: "Engineering", items: [] }],
      },
    }),
  );
  expect(changes[0]).toMatchObject({ before: "Engineering", after: "Eng" });
  expect(toolReviewChangedSinceRequested(args.body, read?.before)).toBe(true);
});

test("a sidebar change that can't be followed reads nothing", () => {
  const { read } = review(
    {
      id: "updateSidebarLayout",
      body: { scope: "personal", changes: [{ op: "remove", itemId: "nope" }] },
    },
    ok({
      items: [],
      hidden: [],
      personal: { revision: 1 },
      workspace: { revision: 1 },
    }),
  );
  expect(read).toBe(undefined);
  expect(sidebarLayoutLines([{ id: "x", type: "agent" }])).toEqual(["Agent"]);
});

const permissions = ok({
  connectionId: "c1",
  serverId: "gmail",
  defaultPermission: "ask",
  tools: [
    {
      name: "send_email",
      title: "Send email",
      permission: "ask",
      actionPermissions: {},
    },
    { name: "list_labels", title: "List labels", permission: null },
  ],
  revision: "r7",
  canManage: true,
  discoveryError: null,
});

test("connector permissions read the tools' permissions now", () => {
  const tools = review(
    {
      id: "updateConnectorToolPermissions",
      pathParameters: { capabilityId: "cap-gmail" },
      body: {
        connectionId: "c1",
        target: "tools",
        toolNames: ["send_email", "list_labels"],
        permission: "allow",
        expectedRevision: "r7",
      },
    },
    permissions,
  );
  expect(tools.plan.arguments).toEqual({
    id: "getConnectorToolPermissions",
    pathParameters: { capabilityId: "cap-gmail" },
    query: { connectionId: "c1" },
  });
  expect(tools.changes).toEqual([
    {
      key: "tools",
      label: "Tools",
      format: "list",
      before: "Send email: Ask\nList labels: Default",
      after: "Send email: Allow\nList labels: Allow",
    },
  ]);
  expect(tools.otherFields).toEqual([]);
  const fallback = review(
    {
      id: "updateConnectorToolPermissions",
      pathParameters: { capabilityId: "cap-gmail" },
      body: { connectionId: "c1", target: "default", permission: "block" },
    },
    permissions,
  );
  expect(fallback.changes).toEqual([
    {
      key: "defaultPermission",
      label: "Every tool by default",
      format: "value",
      before: "Ask",
      after: "Block",
    },
  ]);
});

test("a Site's visibility and its database read the Site", () => {
  const visibility = review(
    {
      id: "updateWorkspaceArtifactVisibility",
      pathParameters: { artifactId: "s1" },
      body: { visibility: "workspace" },
    },
    ok({
      artifact: { id: "s1", visibility: "private", status: "active" },
      versions: [],
    }),
  );
  expect(visibility.plan.arguments).toEqual({
    id: "getWorkspaceArtifact",
    pathParameters: { artifactId: "s1" },
  });
  expect(visibility.changes[0]).toMatchObject({
    before: "Only me",
    after: "Workspace",
  });
  const sql = review(
    {
      id: "updateSiteSqlSettings",
      pathParameters: { artifactId: "s1" },
      body: { enabled: true },
    },
    ok({ enabled: false, tables: [] }),
  );
  expect(sql.changes[0]).toMatchObject({ before: "No", after: "Yes" });
});

test("other app updates pair with the GET at their own path, unwrapping one record", () => {
  const plan = appActionCurrentValueReadPlan({
    id: "updateWorkspaceWebhook",
    pathParameters: { webhookId: "w1" },
    body: { enabled: false, url: "https://new.example" },
  })!;
  expect(plan.arguments).toEqual({
    id: "getWorkspaceWebhook",
    pathParameters: { webhookId: "w1" },
  });
  const webhook = {
    id: "w1",
    enabled: true,
    url: "https://old.example",
    signingSecret: "s3",
  };
  const read = toolReviewCurrentValues(plan, ok({ webhook }));
  expect(read?.before.values).toEqual({
    enabled: true,
    url: "https://old.example",
  });
  // Without its target's id, it can't say which record it reads.
  const noId = { id: "updateWorkspaceWebhook", body: { enabled: false } };
  expect(appActionCurrentValueReadPlan(noId)).toBe(undefined);
});

test("card facts count a paired read's changes, never its values", () => {
  const args = {
    id: "updateWorkspaceSettings",
    body: { memoryEnabled: false, busySend: "queue" },
  };
  const plan = appActionCurrentValueReadPlan(args)!;
  const read = toolReviewCurrentValues(plan, ok({ settings: { memoryEnabled: true } }))!;
  const facts = appActionTargetFacts(args, here, undefined, read);
  expect(facts[0]).toEqual({ label: "Memory", value: "Changed" });
  expect(facts.find((fact) => fact.label === "Also sets")?.value).toBeDefined();
  expect(JSON.stringify(facts)).not.toContain("true");
});

test("Gmail's update_draft writes the whole draft: what it leaves out is cleared", () => {
  const plan = toolReviewReadPlan(GMAIL_UPDATE_DRAFT_READ, {
    draftId: "d1",
    to: ["anna@example.com"],
    subject: "Q4 plan",
    body: "Hi Anna,\nThe plan is attached.",
  })!;
  expect(plan.arguments).toEqual({
    draftId: "d1",
    messageFormat: "FULL_CONTENT",
  });
  const windowsLine = `${String.fromCharCode(13)}\n`;
  const read = toolReviewCurrentValues(plan, {
    toRecipients: ["anna@example.com"],
    ccRecipients: ["boss@example.com"],
    subject: "Q3 plan",
    plaintextBody: `Hi Anna,${windowsLine}The plan is late.${windowsLine}`,
  })!;
  const changes = toolReviewChanges(plan.sent, read.before, read.after);
  expect(changes.map((change) => [change.key, change.before, change.after])).toEqual([
    ["subject", "Q3 plan", "Q4 plan"],
    ["body", "Hi Anna,\nThe plan is late.", "Hi Anna,\nThe plan is attached."],
    ["cc", "boss@example.com", null],
  ]);
  // A new draft (no draft id) reads nothing.
  const create = { to: ["a@b.c"], subject: "x" };
  expect(toolReviewReadPlan(GMAIL_UPDATE_DRAFT_READ, create)).toBe(undefined);
});

test("Calendar's update_event shows the guest list after adding and removing", () => {
  const plan = toolReviewReadPlan(GOOGLE_CALENDAR_UPDATE_EVENT_READ, {
    eventId: "e1",
    calendarId: "primary",
    title: "Standup",
    addAttendees: ["c@x.io"],
    removeAttendees: ["A@x.io"],
  })!;
  const read = toolReviewCurrentValues(plan, {
    timeZone: "Europe/Oslo",
    event: {
      title: "Daily",
      guests: [{ email: "a@x.io" }, { email: "b@x.io" }],
    },
  })!;
  const changes = toolReviewChanges(plan.sent, read.before, read.after);
  expect(changes.map((change) => [change.key, change.before, change.after])).toEqual([
    ["title", "Daily", "Standup"],
    ["guests", "a@x.io\nb@x.io", "b@x.io\nc@x.io"],
  ]);
  expect(toolReviewOtherFields(plan.sent, read.before, read.after)).toEqual([]);
});

test("Linear's save_issue applies its description patch and label changes", () => {
  const read = knownToolReviewCurrentValueRead("www.Linear.app", "save_issue")!;
  expect(knownToolReviewCurrentValueRead("linear.app", "get_issue")).toBe(undefined);
  expect(knownToolReviewCurrentValueRead(undefined, "save_issue")).toBe(undefined);
  // A new issue has no id to read.
  expect(toolReviewReadPlan(read, { title: "New", team: "OPE" })).toBe(undefined);
  const plan = toolReviewReadPlan(read, {
    id: "OPE-749",
    priority: 1,
    state: "In Progress",
    patch: [{ op: "replace", old_string: "TODO", new_string: "Done" }],
    addLabels: ["Bug"],
  })!;
  expect(plan.arguments.id).toBe("OPE-749");
  const issue = {
    id: "OPE-749",
    title: "Fix it",
    description: "Steps\nTODO",
    priority: { value: 3, name: "Medium" },
    status: "Todo",
    labels: [{ name: "Feature" }],
  };
  const json = toolResultJson({
    content: [{ type: "text", text: JSON.stringify(issue) }],
  });
  const values = toolReviewCurrentValues(plan, json)!;
  const changes = toolReviewChanges(plan.sent, values.before, values.after);
  expect(changes.map((change) => [change.key, change.before, change.after])).toEqual([
    ["priority", "Medium", "Urgent"],
    ["state", "Todo", "In Progress"],
    ["description", "Steps\nTODO", "Steps\nDone"],
    ["labels", "Feature", "Feature\nBug"],
  ]);
  // It names the issue it updates.
  expect(values.subject).toBe("OPE-749");
  expect(toolReviewOtherFields(plan.sent, values.before, values.after)).toEqual([]);
  // A patch that wouldn't apply shows nothing for it.
  const ambiguous = [{ op: "replace", old_string: "a", new_string: "b" }];
  expect(applyLinearContentPatch("a a", ambiguous)).toBe(undefined);
});

test("a tool's _meta declaration is plain data, checked", () => {
  expect(
    parseToolReviewCurrentValueRead({
      tool: "get_page",
      arguments: { pageId: { from: "pageId" }, format: { value: "full" } },
      at: "page",
      fields: { title: "properties.title" },
      revision: "version",
      replacesAll: true,
      derive: "not a function",
    }),
  ).toEqual({
    tool: "get_page",
    arguments: { pageId: { from: "pageId" }, format: { value: "full" } },
    at: "page",
    fields: { title: "properties.title" },
    revision: "version",
    replacesAll: true,
  });
  expect(parseToolReviewCurrentValueRead({ tool: "../x", arguments: {} })).toBe(undefined);
  const dotted = { tool: "get", arguments: { a: { from: "__proto__.x" } } };
  expect(parseToolReviewCurrentValueRead(dotted)).toBe(undefined);
  expect(parseToolReviewCurrentValueRead({ tool: "get", arguments: {}, at: "a..b" })).toBe(
    undefined,
  );
  expect(parseToolReviewCurrentValueRead("get")).toBe(undefined);
  // The service's words for coded values, and where the record's name is.
  const worded = parseToolReviewCurrentValueRead({
    tool: "get_ticket",
    arguments: { id: { from: "id" } },
    labels: { priority: { "1": "Urgent", "2": "High" } },
    name: "key",
  })!;
  expect(worded.labels).toEqual({ priority: { "1": "Urgent", "2": "High" } });
  const ticket = toolReviewReadPlan(worded, { id: "T-1", priority: 1 })!;
  const read = toolReviewCurrentValues(ticket, { key: "T-1", priority: 2 })!;
  expect(read.subject).toBe("T-1");
  expect(toolReviewChanges(ticket.sent, read.before, read.after)).toMatchObject([
    { key: "priority", before: "High", after: "Urgent" },
  ]);
  const unworded = { tool: "get", arguments: {}, labels: { priority: { "1": 1 } } };
  expect(parseToolReviewCurrentValueRead(unworded)).toBe(undefined);
  expect(parseToolReviewCurrentValueRead({ tool: "get", arguments: {}, name: "a..b" })).toBe(
    undefined,
  );
});

test("secrets never leave the read", () => {
  expect(withoutSecrets({ a: 1, apiKey: "k", nested: [{ password: "p", b: 2 }] })).toEqual({
    a: 1,
    nested: [{ b: 2 }],
  });
  const plan = toolReviewReadPlan(
    { tool: "get_thing", arguments: { id: { from: "id" } } },
    { id: "t1", token: "new", name: "B" },
  )!;
  const read = toolReviewCurrentValues(plan, { token: "old", name: "A" })!;
  expect(read.before.values).toEqual({ name: "A" });
});

test("saved review context takes after; one saved before it still parses", () => {
  const old = {
    kind: "generic" as const,
    before: { values: { name: "A" }, revision: "1" },
  };
  expect(ToolReviewContext.parse(old)).toEqual(old);
  const next = {
    ...old,
    after: { values: { layout: ["x"] }, replaces: ["changes"] },
  };
  expect(ToolReviewContext.parse(next)).toEqual(next);
  const extra = { ...old, after: { values: {}, extra: 1 } };
  expect(ToolReviewContext.safeParse(extra).success).toBe(false);
});

test("an error result or one with several parts isn't read", () => {
  const text = { type: "text", text: "{}" };
  expect(toolResultJson({ isError: true, content: [text] })).toBe(undefined);
  expect(toolResultJson({ structuredContent: { a: 1 } })).toEqual({ a: 1 });
  expect(toolResultJson({ content: [text, text] })).toBe(undefined);
});
