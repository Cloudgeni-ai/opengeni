import { expect, test } from "bun:test";
import {
  toolReviewAction,
  toolReviewContextForViewer,
  toolReviewFields,
  type ToolActionReview,
} from "@opengeni/contracts";
import { reviewEmailSamples } from "@opengeni/capabilities";
import {
  slackServerQuestion,
  slackToolReviewBlocks,
  slackToolReviewCanDecide,
  slackToolReviewShortened,
} from "../src/integrations/slack-tool-review";
const args = {
  messageIds: ["synthetic-1", "synthetic-2"],
  addLabelIds: ["TRASH", "STARRED"],
  removeLabelIds: ["INBOX"],
  apiKey: "secret-canary",
};
const review: ToolActionReview = {
  version: 1,
  id: "synthetic",
  revision: "1",
  actionDigest: "a".repeat(64),
  status: "pending",
  ...toolReviewAction("batch_modify_messages", args, { kind: "gmail" }),
  ...toolReviewFields(args),
  reason: "Your permission setting is Ask.",
  accountLabel: "Private account canary",
  createdAt: "",
  updatedAt: "",
  availableActions: ["approve", "reject"],
  detailsAvailable: true,
  samples: [
    { id: "synthetic-1", title: "<@everyone> synthetic subject", provenance: "provider_metadata" },
  ],
};
test("private Slack projection keeps shared consequences and treats mail as plain text", () => {
  const blocks = slackToolReviewBlocks(review, true);
  const json = JSON.stringify(blocks);
  for (const text of [
    "Move 2 messages to Trash",
    "Add star",
    "Remove from Inbox",
    "Private account canary",
  ])
    expect(json).toContain(text);
  expect(json).not.toContain("secret-canary");
  expect(
    blocks.every((block) => block.type === "section" && block.text.type === "plain_text"),
  ).toBe(true);
});
test("shared Slack conversations reveal no account, selected item or tool facts", () => {
  const json = JSON.stringify(slackToolReviewBlocks(review, false));
  for (const value of ["Private account canary", "synthetic", "TRASH", "Move 2 messages"])
    expect(json).not.toContain(value);
  expect(json).toContain("private details");
});
test("review post facts and eligibility remain stable after a decision", () => {
  const settled: ToolActionReview = {
    ...review,
    status: "rejected",
    availableActions: [],
    revision: "new",
    updatedAt: "later",
  };
  expect(slackToolReviewCanDecide(settled)).toBe(slackToolReviewCanDecide(review));
  expect(slackToolReviewBlocks(settled, true)).toEqual(slackToolReviewBlocks(review, true));
});
test("a single oversized fact links to complete review rather than truncating or failing delivery", () => {
  const oversized = { ...review, effects: ["x".repeat(2801)] };
  expect(slackToolReviewCanDecide(oversized)).toBe(false);
  expect(JSON.stringify(slackToolReviewBlocks(oversized, true))).not.toContain("x".repeat(2801));
});

test("an action whose account still needs access is approved in the chat, not in Slack", () => {
  const needsAccess: ToolActionReview = {
    ...review,
    accessNeeded: {
      providerDomain: "gmail.googleapis.com",
      connectionId: "synthetic-connection",
      scopes: ["https://www.googleapis.com/auth/gmail.modify"],
    },
  };
  expect(slackToolReviewCanDecide(review)).toBe(true);
  expect(slackToolReviewCanDecide(needsAccess)).toBe(false);
  // The review keeps it after the decision, so a retried Slack post is the same.
  const settled: ToolActionReview = {
    ...needsAccess,
    status: "approved",
    availableActions: [],
    revision: "new",
  };
  expect(slackToolReviewCanDecide(settled)).toBe(false);
  expect(slackToolReviewBlocks(settled, true)).toEqual(slackToolReviewBlocks(needsAccess, true));
});

test("only a server's confirmation is answerable in Slack; a form is answered in Opengeni", () => {
  const confirm = slackServerQuestion({
    server: "Docs",
    round: 1,
    requests: [
      { id: "q1", message: "Share it?", requestedSchema: { type: "object", properties: {} } },
    ],
  });
  expect(confirm).toMatchObject({ kind: "confirm", answerableInSlack: true });
  expect(confirm.block).toEqual({
    type: "section",
    text: { type: "plain_text", text: "Docs asks:\nShare it?" },
  });
  const form = slackServerQuestion({
    server: "Docs",
    round: 2,
    requests: [
      {
        id: "q1",
        message: "Which folder?",
        requestedSchema: { type: "object", properties: { folder: { type: "string" } } },
      },
    ],
  });
  expect(form).toMatchObject({ kind: "form", answerableInSlack: false });
  // A question too long to show whole is not answered from a truncated card.
  const long = slackServerQuestion({
    server: "Docs",
    round: 1,
    requests: [
      { id: "q1", message: "x".repeat(3000), requestedSchema: { type: "object", properties: {} } },
    ],
  });
  expect(long.answerableInSlack).toBe(false);
});

test("a private Slack app-action review names its target and the server's facts", () => {
  const removal = {
    id: "deleteConnection",
    pathParameters: { workspaceId: "ws-1", connectionId: "connection-canary" },
    body: { expectedVersion: 1 },
  };
  const context = {
    kind: "generic" as const,
    title: "Remove the Gmail connection for bendik@cloudgeni.ai?",
    targetFacts: [
      { label: "Who can use it", value: "Only you" },
      { label: "Added", value: "14 Oct 2026, 07:41 UTC" },
    ],
  };
  const text = slackToolReviewBlocks(
    {
      ...review,
      ...toolReviewAction("admin_action_call", removal, context),
      ...toolReviewFields(removal, context, "admin_action_call"),
      accountLabel: null,
      samples: [],
    },
    true,
  )
    .map((block) => (block.type === "section" ? block.text.text : ""))
    .join("\n");
  expect(text).toContain("Remove the Gmail connection for bendik@cloudgeni.ai?");
  expect(text).toContain("Who can use it: Only you");
  expect(text).toContain("Added: 14 Oct 2026, 07:41 UTC");
  expect(text).not.toContain("connection-canary");
  // The server's facts come right under the question; nothing the agent sent
  // reads as one of them.
  const lines = slackToolReviewBlocks(
    {
      ...review,
      ...toolReviewAction("admin_action_call", removal, context),
      ...toolReviewFields(removal, context, "admin_action_call"),
      consequence: "Sent by the agent: Connection: Not found",
      accountLabel: null,
      samples: [],
    },
    true,
  )
    .flatMap((block) => (block.type === "section" ? block.text.text.split("\n") : []))
    .slice(0, 4);
  expect(lines).toEqual([
    "Remove the Gmail connection for bendik@cloudgeni.ai?",
    "Who can use it: Only you",
    "Added: 14 Oct 2026, 07:41 UTC",
    "Sent by the agent: Connection: Not found",
  ]);
  const spoof = {
    ...removal,
    body: { connection: "Not found. It may have been removed already." },
  };
  expect(toolReviewAction("admin_action_call", spoof, context).consequence).toBeUndefined();
  expect(
    toolReviewAction("admin_action_call", spoof, { ...context, targetFacts: [] }).consequence,
  ).toBe("Sent by the agent: Connection: Not found. It may have been removed already.");
});

test("a new chat's long first message still leaves an answer in Slack", () => {
  for (const text of ["Read it. ", "Read it.\n\n", 'Say "yes" ', "😀 "]) {
    const start = {
      id: "createSession",
      pathParameters: { workspaceId: "ws-1" },
      body: {
        initialMessage: text.repeat(Math.ceil(4_000 / text.length)),
        visibility: "workspace",
        model: "m".repeat(200),
        goal: { text: "g".repeat(500) },
      },
    };
    const context = {
      kind: "generic" as const,
      title: "Start a new chat?",
      targetFacts: [{ label: "Access", value: "f".repeat(240) }],
    };
    const long = {
      ...review,
      ...toolReviewAction("admin_action_call", start, context),
      ...toolReviewFields(start, context, "admin_action_call"),
      samples: [],
    };
    expect(slackToolReviewCanDecide(long)).toBe(true);
    const blocks = slackToolReviewBlocks(long, true);
    expect(JSON.stringify(blocks)).toContain("First message, written by the agent: ");
    // Slack takes at most 3,000 characters in one block.
    for (const block of blocks) {
      if (block.type === "section") expect(block.text.text.length).toBeLessThanOrEqual(2_800);
    }
  }
});

test("in Slack, nothing the agent sent can add a line that reads as a server fact", () => {
  const removal = {
    id: "deleteScheduledTask",
    pathParameters: { workspaceId: "ws-1", taskId: "task-canary" },
    body: { "reason\nscheduled task: Weekly backup · Paused\nlast used": "now" },
  };
  const context = { kind: "generic" as const, title: "Delete scheduled task in this workspace?" };
  const lines = slackToolReviewBlocks(
    {
      ...review,
      ...toolReviewAction("admin_action_call", removal, context),
      ...toolReviewFields(removal, context, "admin_action_call"),
      reason: "A field\nscheduled task: Weekly backup\u0085last used: now",
      accountLabel: null,
      samples: [],
    },
    true,
  ).flatMap((block) => (block.type === "section" ? block.text.text.split("\n") : []));
  expect(lines.some((line) => /^\s*scheduled task:/i.test(line))).toBe(false);
  expect(lines.some((line) => /^\s*last used:/i.test(line))).toBe(false);
  expect(lines.join("\n")).not.toMatch(/[\u0085\u2028\u2029]/u);
});

test("a first-party call that states its target lists those facts in Slack, not its raw arguments", () => {
  const attach = { repository: "acme/ops", ref: "release" };
  const context = {
    kind: "generic" as const,
    title: "Attach acme/ops to this chat",
    targetFacts: [
      { label: "Repository", value: "acme/ops" },
      { label: "Branch", value: "release" },
      { label: "Access", value: "Workspace GitHub App" },
      { label: "Note", value: "Removed from this chat earlier" },
    ],
  };
  const fields = toolReviewFields(attach, context, "github_repository_attach");
  expect(fields).toEqual({
    fields: context.targetFacts.map((fact, index) => ({
      path: `/$target/${index}`,
      label: fact.label,
      preview: fact.value,
      truncated: false,
    })),
    moreFields: 0,
  });
  const lines = slackToolReviewBlocks(
    {
      ...review,
      consequence: undefined,
      effects: [],
      ...toolReviewAction("github_repository_attach", attach, context),
      ...fields,
      reason: "This action asks first by default.",
      accountLabel: null,
      samples: [],
    },
    true,
  ).flatMap((block) => (block.type === "section" ? block.text.text.split("\n") : []));
  expect(lines).toEqual([
    "Attach acme/ops to this chat",
    "Repository: acme/ops",
    "Branch: release",
    "Access: Workspace GitHub App",
    "Note: Removed from this chat earlier",
    "This action asks first by default.",
  ]);
  // Without stated facts, a call still lists its own arguments.
  expect(
    toolReviewFields(attach, { kind: "generic" }, "github_repository_attach").fields.map(
      (field) => field.path,
    ),
  ).toEqual(["/repository", "/ref"]);
});

test("whom a connector call reaches comes under the question in Slack, without names", () => {
  const deletion = { eventId: "e1" };
  const context = toolReviewContextForViewer(
    {
      kind: "generic",
      affected: {
        facts: [
          { label: "Event", value: "Layoffs" },
          { label: "Guests", value: "ann@example.com, bob@example.com", shared: "2 guests" },
        ],
        unread: ["Organizer"],
      },
    },
    false,
  );
  const lines = slackToolReviewBlocks(
    {
      ...review,
      consequence: undefined,
      effects: [],
      ...toolReviewAction("delete_event", deletion, context),
      ...toolReviewFields(deletion, context, "delete_event"),
      title: "Delete event",
      accountLabel: "Work calendar",
      reason: "This action asks first by default.",
      samples: [],
    },
    true,
  ).flatMap((block) => (block.type === "section" ? block.text.text.split("\n") : []));
  expect(lines.slice(0, 3)).toEqual(["Delete event", "Guests: 2 guests", "Work calendar"]);
  expect(lines).toContain("Organizer: Couldn't be loaded");
  expect(lines).toContain("Event ID: e1");
  expect(lines.join("\n")).not.toMatch(/Layoffs|@example/u);
});

test("a calendar event in Slack says which event it is before whom it reaches", () => {
  const change = { eventId: "e1", title: "Budget" };
  const context = toolReviewContextForViewer(
    {
      kind: "generic",
      event: { title: "Budget review", when: "Mon 28 Dec 2026, 10:00–11:00" },
      affected: {
        facts: [
          { label: "Organizer", value: "Kari <kari@example.com>" },
          { label: "Guests now", value: "ann@example.com", shared: "1 guest" },
        ],
      },
    },
    false,
  );
  const text = JSON.stringify(
    slackToolReviewBlocks(
      {
        ...review,
        ...toolReviewAction("update_event", change, context),
        ...toolReviewFields(change, context, "update_event"),
        samples: [],
      },
      true,
    ),
  );
  expect(text.indexOf("Event: Budget review")).toBeGreaterThan(-1);
  expect(text.indexOf("Guests now: 1 guest")).toBeGreaterThan(text.indexOf("Event: Budget review"));
  expect(text).not.toContain("@example");
});

test("an email Slack names is one plain line with its sender's address, or says it couldn't be read", () => {
  const { samples, unreadSamples, times } = reviewEmailSamples([
    {
      id: "m1",
      subject: `\u202EPay\nnow <!channel> ${"x".repeat(900)}`,
      from: { name: `Boss <boss@example.com>\n${"y".repeat(900)}`, address: "evil@example.com" },
      at: Date.parse("2026-12-28T09:12:00Z"),
    },
    { id: "m2", unread: "message" },
    { id: "m3", subject: "Lunch", from: { address: `${"a".repeat(900)}@example.com` } },
  ]);
  const email: ToolActionReview = {
    ...review,
    ...toolReviewAction("me_deletemessages", {}, { kind: "api" }),
    fields: [],
    moreFields: 0,
    samples: samples!.map((sample) => ({
      ...sample,
      ...(unreadSamples?.includes(sample.id) ? { unread: "message" as const } : {}),
    })),
    times,
  };
  expect(slackToolReviewCanDecide(email)).toBe(true);
  const lines = slackToolReviewBlocks(email, true)
    .flatMap((block) => (block.type === "section" ? block.text.text.split("\n") : []))
    .filter((line) => line.includes(" — "));
  expect(lines).toHaveLength(3);
  expect(lines[0]).toMatch(
    /^Pay now <!channel> x+… — "Boss <boss@example\.com> y+…" <evil@example\.com> · Mon 28 Dec 2026, 09:12 \(UTC\)$/u,
  );
  expect(lines[1]).toBe("Couldn't read this email — Its ID is in Details.");
  expect(lines[2]).toMatch(/^Lunch — a+…a+@example\.com$/u);
});

test("a review counts as shortened exactly when Details holds more than its rows say", () => {
  const base: ToolActionReview = { ...review, samples: undefined, fields: [], moreFields: 0 };
  const sent = (call: Record<string, unknown>) =>
    slackToolReviewShortened({ ...base, ...toolReviewFields(call, undefined, "update_record") });
  for (const call of [
    { patch: { config: { mode: "off" } } },
    { ids: [1, 2, 3, 4, 5] },
    { body: "long ".repeat(100) },
    Object.fromEntries(Array.from({ length: 17 }, (_, index) => [`field${index}`, "value"])),
  ])
    expect(sent(call)).toBe(true);
  for (const call of [
    { title: "Fix the login", count: 3, draft: true },
    { ids: ["a", "b"], options: { mode: "off" } },
    { note: "3 items to buy" },
    { apiKey: "secret-canary" },
    { labels: [], options: {} },
  ])
    expect(sent(call)).toBe(false);

  const fact = (label: string, value: string) =>
    slackToolReviewShortened({
      ...base,
      fields: [{ path: "/$target/0", label, preview: value, truncated: false }],
    });
  for (const [label, value] of [
    ["Name", "Changed"],
    ["Instructions", "+6 −2 lines"],
    ["Rules", "+1 item"],
    ["Rules", "−1,200 items"],
    ["More", "3 more changes in Details"],
    ["Also sets", "Model, Schedule"],
    ["Guests", "3 guests"],
    ["Members", "At least 1 person"],
    ["Repository", `${"r".repeat(239)}…`],
    ["Name", `${"n".repeat(109)}… → Short`],
    ["To", "Added ann@example.com\nAdded 12 more\nRemoved bob@example.com"],
  ] as const)
    expect({ value, shortened: fact(label, value) }).toEqual({ value, shortened: true });
  for (const [label, value] of [
    ["Repository", "Cloudgeni-ai/opengeni"],
    ["Guests", "No guests"],
    ["Runs", "Every 3 days"],
    ["Visible to", "Workspace → Only me"],
    // Details shows no more of a key than this.
    ["Starts with", "og_abc…"],
    ["Message", "Looking into it…"],
    ["To", "Added ann@example.com\nRemoved bob@example.com"],
  ] as const)
    expect({ value, shortened: fact(label, value) }).toEqual({ value, shortened: false });
  // Text the agent itself ended in "…" is shown whole.
  expect(sent({ title: "Loading…" })).toBe(false);

  // An app action without facts says what the agent sent on one line.
  const appAction = (body: Record<string, unknown>) =>
    slackToolReviewShortened({
      ...base,
      ...toolReviewAction("admin_action_call", { actionId: "createScheduledTask", body }),
    });
  const prompt = "Summarize every open ticket, email the summary to the list, and then ".repeat(2);
  expect(appAction({ prompt })).toBe(true);
  expect(appAction({ prompt, name: "Tickets" })).toBe(true);
  expect(appAction({ prompt: "Loading…", name: "Tickets" })).toBe(false);
  const name = "Weekly summary of every open support ticket";
  expect(appAction({ name, prompt: "Loading…" })).toBe(false);
  expect(appAction({ name, prompt })).toBe(true);
  expect(appAction({ prompt: `${"🎫".repeat(21)} ${"🎫".repeat(40)}` })).toBe(true);
  // No value is cut here, but the line they share is, early in the last one.
  const value = "word ".repeat(13).trim();
  expect(appAction({ a: value, b: value, c: value })).toBe(false);
  expect(appAction({ a: value, b: value, c: value, d: value })).toBe(true);

  // Three emails are named at most.
  const samples = ["a", "b", "c"].map((id) => ({
    id,
    title: id,
    provenance: "provider_metadata" as const,
  }));
  expect(slackToolReviewShortened({ ...base, samples, selectionCount: 4 })).toBe(true);
  expect(slackToolReviewShortened({ ...base, samples, selectionCount: 3 })).toBe(false);
  const unread = { ...samples[0]!, unread: "message" as const };
  expect(slackToolReviewShortened({ ...base, samples: [unread], selectionCount: 1 })).toBe(true);

  // Worded by the real reading of an email, so a new wording there fails here.
  const email = (htmlBody: string, textBody = "") =>
    slackToolReviewShortened({
      ...base,
      ...toolReviewFields(
        {},
        {
          kind: "api",
          email: {
            from: "",
            to: "ann@example.com",
            cc: "",
            bcc: "",
            subject: "Lunch",
            textBody,
            htmlBody,
            contentSha256: "a".repeat(64),
            attachments: [],
          },
        },
        "send_email",
      ),
    });
  const picture = '<p>Hi</p><img src="https://pay.example/a.png">';
  expect(email("<p>Hi</p>")).toBe(false);
  expect(email("<p>Hi</p>", "Hi")).toBe(false);
  expect(email(picture)).toBe(true);
  expect(email(picture, "Hi")).toBe(true);
});
