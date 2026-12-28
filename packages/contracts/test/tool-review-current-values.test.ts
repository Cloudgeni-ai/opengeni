import { expect, test } from "bun:test";
import {
  appActionCurrentValueReadPlan,
  sidebarLayoutLines,
} from "../src/app-action-current-values";
import { appActionTargetFacts } from "../src/app-actions";
import { ToolReviewContext } from "../src/tool-action-review";
import { toolReviewFields } from "../src/tool-review-presentation";
import {
  toolReviewChangedSinceRequested,
  toolReviewChanges,
  toolReviewOtherFields,
} from "../src/tool-review-changes";
import {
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
      key: "appsPlacement",
      label: "Apps",
      format: "value",
      before: "In Sessions",
      after: "Own section",
    },
  ]);
});

test("sidebar menu entries read by the names the sidebar shows, in effect", () => {
  const { changes } = review(
    {
      id: "updateSidebarLayout",
      body: {
        scope: "workspace",
        changes: [
          {
            op: "options",
            hiddenNavEntries: ["knowledge", "get_started"],
            navOrder: ["inbox", "new_session", "setup"],
          },
        ],
      },
    },
    ok({
      items: [],
      hidden: [],
      personal: { available: true, revision: 0, customized: false },
      workspace: { revision: 2, canEdit: true, items: [], options: {} },
    }),
  );
  expect(changes.map((change) => [change.label, change.before, change.after])).toEqual([
    ["Hidden menu entries", null, "Knowledge\nGet started"],
    ["Menu order", "Default", "Inbox\nNew session\nMore"],
  ]);
  expect(JSON.stringify(changes)).not.toContain("get_started");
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
  // The API says how it cut a result short with an object.
  const trimmed = { ...cut, truncated: { returnedItems: 1, totalItems: 3 } };
  expect(toolReviewCurrentValues(plan, trimmed)).toBe(undefined);
  expect(toolReviewCurrentValues(plan, ok("text"))).toBe(undefined);
});

test("a cloud identity update keeps what it leaves out of enabled and an AWS lifetime", () => {
  const roleArn = "arn:aws:iam::123456789012:role/opengeni-agent";
  const args = {
    id: "putWorkspaceCloudIdentity",
    pathParameters: { cloud: "aws" },
    body: { roleArn: `${roleArn}-v2`, federation: "web_identity" },
  };
  const { plan, changes } = review(
    args,
    ok({
      aws: {
        roleArn,
        region: "eu-north-1",
        durationSeconds: 7200,
        enabled: false,
        federation: "web_identity",
      },
    }),
  );
  expect(plan.arguments).toEqual({ id: "getWorkspaceCloudIdentities" });
  expect(changes).toContainEqual(
    expect.objectContaining({ key: "region", before: "eu-north-1", after: null }),
  );
  // The server keeps the saved lifetime and pause: no change is shown for them.
  expect(changes.some((change) => change.key === "durationSeconds")).toBe(false);
  expect(changes.some((change) => change.key === "enabled")).toBe(false);
});

test("a workspace AWS role update reads the role and shows what PUT clears", () => {
  const roleArn = "arn:aws:iam::123456789012:role/opengeni-agent";
  const args = { id: "putWorkspaceAwsRole", body: { roleArn: `${roleArn}-v2` } };
  const answer = (enabled: boolean) =>
    ok({
      deploymentEnabled: true,
      awsRole: {
        workspaceId: "ws-1",
        roleArn,
        externalId: "opengeni-0123456789abcdef0123456789abcdef",
        region: "eu-north-1",
        durationSeconds: null,
        enabled,
        createdAt: "2026-12-07T00:00:00.000Z",
        updatedAt: "2026-12-07T00:00:00.000Z",
      },
    });
  const { plan, changes } = review(args, answer(true));
  expect(plan.arguments).toEqual({ id: "getWorkspaceAwsRole" });
  expect(changes).toMatchObject([
    { key: "roleArn", before: roleArn, after: `${roleArn}-v2` },
    { key: "region", before: "eu-north-1", after: null },
  ]);
  // A PUT without `enabled` turns a paused role back on, and says so.
  const resumed = review(args, answer(false)).changes;
  expect(resumed).toContainEqual(
    expect.objectContaining({ key: "enabled", before: "No", after: "Yes" }),
  );
  // One that keeps it paused shows no such change.
  const paused = review({ ...args, body: { ...args.body, enabled: false } }, answer(false));
  expect(paused.changes.some((change) => change.key === "enabled")).toBe(false);
  // No role yet: nothing to compare.
  const plan2 = appActionCurrentValueReadPlan(args)!;
  expect(toolReviewCurrentValues(plan2, ok({ deploymentEnabled: true, awsRole: null }))).toBe(
    undefined,
  );
});

test("only updates are read, and not twice", () => {
  expect(appActionCurrentValueReadPlan({ id: "createAgent", body: { name: "A" } })).toBe(undefined);
  expect(appActionCurrentValueReadPlan({ id: "getWorkspace" })).toBe(undefined);
  const empty = { id: "updateWorkspaceSettings", body: {} };
  expect(appActionCurrentValueReadPlan(empty)).toBe(undefined);
  // Read from Opengeni's own records already when the card is worded.
  const ids = { agentId: "a", templateId: "t", taskId: "s", connectionId: "c" };
  for (const id of ["updateAgent", "updateBotTemplate", "updateScheduledTask"])
    expect(
      appActionCurrentValueReadPlan({
        id,
        body: { name: "x" },
        pathParameters: ids,
      }),
    ).toBe(undefined);
  // A read that needs query parameters the update doesn't carry isn't made.
  expect(
    appActionCurrentValueReadPlan({
      id: "updateSessionMcpToolPermissions",
      pathParameters: { sessionId: "s" },
      body: { tools: {} },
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
  workspace: {
    revision: 9,
    canEdit: true,
    // Where a hidden item comes back: after the items before it here.
    items: [
      { id: "g1", type: "group", label: "Engineering", items: [] },
      { id: "l1", type: "link", label: "Docs", url: "https://x.y" },
      { id: "pinned-apps", type: "live_list", list: "pinned_apps" },
    ],
  },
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
  expect(changes.map((change) => change.key)).toEqual(["layout", "appsPlacement"]);
  expect(changes[0]).toMatchObject({
    label: "Sidebar",
    format: "list",
    before: "Engineering\nEngineering › Board\nPinned apps",
    after: "Engineering\nDocs\nPinned apps\nOps",
  });
  expect(changes[1]).toMatchObject({ before: "In Sessions", after: "Own section" });
  // The list of changes is what the lines show; it isn't named again.
  expect(otherFields).toEqual([]);
  expect(toolReviewChangedSinceRequested(args.body, read?.before)).toBe(false);
  // Without the default's items (not an admin) its place isn't known: nothing is guessed.
  const notAdmin = { ...personalSidebar, workspace: { revision: 9, canEdit: false } };
  expect(review(args, ok(notAdmin)).changes.map((change) => change.key)).toEqual([]);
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
      group: "write",
      permission: "ask",
      inherited: false,
      approvalRequired: true,
      actionPermissions: [{ actionName: "draft", permission: "allow" }],
    },
    {
      name: "list_labels",
      title: "List labels",
      group: "read",
      permission: "ask",
      inherited: true,
      approvalRequired: true,
    },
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
  // Each tool its own row, under the name people see.
  expect(tools.changes).toEqual([
    { key: "Send email", label: "Send email", format: "value", before: "Ask", after: "Allow" },
    {
      key: "List labels",
      label: "List labels",
      format: "value",
      before: "Ask (default)",
      after: "Allow",
    },
  ]);
  expect(tools.otherFields).toEqual([]);
  // When nothing changes in effect, pinning a tool to what it follows still shows.
  const already = review(
    {
      id: "updateConnectorToolPermissions",
      pathParameters: { capabilityId: "cap-gmail" },
      body: {
        connectionId: "c1",
        target: "tools",
        toolNames: ["send_email", "list_labels"],
        permission: "ask",
      },
    },
    permissions,
  );
  expect(already.changes).toEqual([
    {
      key: "List labels",
      label: "List labels",
      format: "value",
      before: "Ask (default)",
      after: "Ask",
    },
  ]);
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
  // An action's own permission, else its tool's.
  const action = (actionName: string, permission: string | null) =>
    review(
      {
        id: "updateConnectorToolPermissions",
        pathParameters: { capabilityId: "cap-gmail" },
        body: {
          connectionId: "c1",
          target: "action",
          toolName: "send_email",
          actionName,
          permission,
        },
      },
      permissions,
    ).changes[0];
  expect(action("draft", "ask")).toMatchObject({
    label: "Send email › draft",
    before: "Allow",
    after: "Ask",
  });
  expect(action("send", "block")).toMatchObject({
    label: "Send email › send",
    before: "Ask (default)",
    after: "Block",
  });
  // Setting one that follows the default back to it changes nothing.
  const reset = review(
    {
      id: "updateConnectorToolPermissions",
      pathParameters: { capabilityId: "cap-gmail" },
      body: { connectionId: "c1", target: "tools", toolNames: ["list_labels"], permission: null },
    },
    permissions,
  );
  expect(reset.changes).toEqual([]);
});

test("many tools, or a name that can't be a row's label, read as one list", () => {
  const change = (tools: Array<{ name: string; title: string }>) =>
    review(
      {
        id: "updateConnectorToolPermissions",
        pathParameters: { capabilityId: "cap" },
        body: {
          connectionId: "c1",
          target: "tools",
          toolNames: tools.map((tool) => tool.name),
          permission: "allow",
        },
      },
      ok({
        connectionId: "c1",
        defaultPermission: "ask",
        tools: tools.map((tool) => ({ ...tool, permission: "ask", inherited: false })),
      }),
    ).changes;
  const many = Array.from({ length: 30 }, (_, index) => ({
    name: `tool_${index}`,
    title: `Tool ${index}`,
  }));
  expect(change(many)).toMatchObject([
    { key: "tools", format: "list", before: expect.stringContaining("Tool 29: Ask") },
  ]);
  // A tool named like a secret is still shown: as a list line, not a hidden row.
  expect(
    change([
      { name: "rotate", title: "Rotate token" },
      { name: "list", title: "List repos" },
    ]),
  ).toEqual([
    {
      key: "tools",
      label: "Tools",
      format: "list",
      before: "Rotate token: Ask\nList repos: Ask",
      after: "Rotate token: Allow\nList repos: Allow",
    },
  ]);
  // Nor does a tool named like another field take that field's label.
  expect(change([{ name: "layout", title: "layout" }])).toMatchObject([
    { key: "tools", before: "layout: Ask", after: "layout: Allow" },
  ]);
  // A title in Title Case is still its own row, read in sentence case.
  expect(change([{ name: "create_pr", title: "Create Pull Request" }])).toMatchObject([
    { key: "Create Pull Request", label: "Create pull request", before: "Ask", after: "Allow" },
  ]);
});

test("a permission change for more tools than are shown reads nothing", () => {
  const many = Array.from({ length: 70 }, (_, index) => `tool_${index}`);
  const { read } = review(
    {
      id: "updateConnectorToolPermissions",
      pathParameters: { capabilityId: "cap" },
      body: { connectionId: "c1", target: "tools", toolNames: many, permission: "allow" },
    },
    ok({
      connectionId: "c1",
      defaultPermission: null,
      tools: many.map((name) => ({ name, permission: "ask", inherited: false })),
    }),
  );
  // The card names the fields instead of showing part of the change.
  expect(read).toBe(undefined);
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
  const icon = review(
    {
      id: "updateWorkspaceArtifactAvatar",
      pathParameters: { artifactId: "s1" },
      body: { avatar: null },
    },
    ok({ artifact: { id: "s1", avatar: { kind: "emoji", emoji: "📊", hue: 210 } }, versions: [] }),
  );
  expect(icon.plan.arguments).toEqual({
    id: "getWorkspaceArtifact",
    pathParameters: { artifactId: "s1" },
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
  // A Site's status names the version it expects: a newer one says so.
  const status = review(
    {
      id: "setWorkspaceArtifactStatus",
      pathParameters: { artifactId: "s1" },
      body: { status: "archived", expectedCurrentVersionId: "v1" },
    },
    ok({ artifact: { id: "s1", status: "active", currentVersion: { id: "v2" } } }),
  );
  expect(status.read?.before.revision).toBe("v2");
  expect(
    toolReviewChangedSinceRequested(
      { status: "archived", expectedCurrentVersionId: "v1" },
      status.read?.before,
    ),
  ).toBe(true);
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
  // A current value with a secret in its text isn't kept: the field is named.
  const secretUrl = { ...webhook, url: "https://hooks.slack.com/services/T1/B2/abcdef" };
  const masked = toolReviewCurrentValues(plan, ok({ webhook: secretUrl }))!;
  expect(masked.before.values).toEqual({ enabled: true });
  expect(JSON.stringify(masked)).not.toContain("abcdef");
  expect(toolReviewOtherFields(plan.sent, masked.before, masked.after)).toEqual(["URL"]);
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

test("a derived result dropped for its size names the fields it stands for", () => {
  const plan = toolReviewReadPlan(
    {
      tool: "get_doc",
      arguments: { id: { from: "id" } },
      derive: (record, sent) => ({
        before: { body: record.body, words: record.words },
        after: { body: `${String(record.body)}${String(sent.append)}`, words: 2 },
        replaces: ["append"],
      }),
    },
    { id: "d1", append: "x".repeat(70_000), title: "New" },
  )!;
  const read = toolReviewCurrentValues(plan, { body: "a", words: 1, title: "Old" })!;
  // The oversized body is left out, so "Append" is named, not hidden.
  expect(read.before.values.body).toBe(undefined);
  expect(read.after?.replaces).toEqual(["id"]);
  expect(toolReviewOtherFields(plan.sent, read.before, read.after)).toContain("Append");
});

test("a read never takes content from the call to name what it reads", () => {
  const read = { tool: "get_draft", arguments: { draftId: { from: "draftId" } } };
  expect(toolReviewReadPlan(read, { draftId: "d1", body: "Hi" })).toBeDefined();
  expect(toolReviewReadPlan(read, { draftId: "a\nb", body: "Hi" })).toBe(undefined);
  expect(toolReviewReadPlan(read, { draftId: "x".repeat(257), body: "Hi" })).toBe(undefined);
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
  // A name only the read found (not what the call sends) never reaches the title.
  expect(toolReviewCurrentValues(ticket, { key: "Salary talk", priority: 2 })!.subject).toBe(
    undefined,
  );
  // Nor one carrying a secret, though the call sent it.
  const secretId = "https://example.com/private?token=abcdefghijklmnop";
  const page = toolReviewReadPlan(worded, { id: secretId, priority: 1 })!;
  expect(toolReviewCurrentValues(page, { key: secretId, priority: 2 })!.subject).toBe(undefined);
  expect(toolReviewChanges(ticket.sent, read.before, read.after)).toMatchObject([
    { key: "priority", before: "High", after: "Urgent" },
  ]);
  const unworded = { tool: "get", arguments: {}, labels: { priority: { "1": 1 } } };
  expect(parseToolReviewCurrentValueRead(unworded)).toBe(undefined);
  expect(parseToolReviewCurrentValueRead({ tool: "get", arguments: {}, name: "a..b" })).toBe(
    undefined,
  );
  // A declaration past a limit is refused whole, never cut to fit.
  const manyArgs = Object.fromEntries(
    Array.from({ length: 17 }, (_, index) => [`a${index}`, { from: `a${index}` }]),
  );
  expect(parseToolReviewCurrentValueRead({ tool: "get", arguments: manyArgs })).toBe(undefined);
  const manyFields = Object.fromEntries(
    Array.from({ length: 65 }, (_, index) => [`f${index}`, `f${index}`]),
  );
  expect(parseToolReviewCurrentValueRead({ tool: "get", arguments: {}, fields: manyFields })).toBe(
    undefined,
  );
  expect(
    parseToolReviewCurrentValueRead({ tool: "get", arguments: {}, merge: ["ok", "../x"] }),
  ).toBe(undefined);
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

test("the card leaves out the record id its title already names", () => {
  const context = {
    kind: "generic" as const,
    title: "Update ABC-12 in Linear",
    after: { values: {}, replaces: ["id"] },
  };
  const card = toolReviewFields({ id: "ABC-12", priority: 1 }, context, "save_issue");
  expect(card.fields.map((field) => field.label)).toEqual(["Priority"]);
  // Only a whole name counts, and only for an argument that names the record.
  expect(
    toolReviewFields({ id: "ABC-1", priority: 1 }, context, "save_issue").fields.map(
      (field) => field.label,
    ),
  ).toEqual(["ID", "Priority"]);
  expect(
    toolReviewFields({ id: "ABC-12" }, { ...context, after: { values: {} } }, "save_issue").fields,
  ).toHaveLength(1);
  // A title a server words itself never hides an argument.
  expect(
    toolReviewFields({ id: "ABC-12" }, { ...context, title: "Close ABC-12 now" }, "save_issue")
      .fields,
  ).toHaveLength(1);
});
