import { expect, test } from "bun:test";
import {
  toolResultJson,
  toolReviewCurrentValues,
  toolReviewReadPlan,
} from "@opengeni/contracts/tool-review-current-values";
import { toolReviewChanges, toolReviewOtherFields } from "@opengeni/contracts";
import {
  applyLinearContentPatch,
  GMAIL_BODY_NOT_SHOWN,
  GMAIL_UPDATE_DRAFT_READ,
  knownToolReviewCurrentValueRead,
} from "../src/tool-review-known-reads";

const rows = (changes: ReturnType<typeof toolReviewChanges>) =>
  changes.map((change) => [change.key, change.before, change.after]);

test("Gmail's update_draft writes the whole draft: what it leaves out is removed", () => {
  const plan = toolReviewReadPlan(GMAIL_UPDATE_DRAFT_READ, {
    draftId: "d1",
    to: ["anna@example.com"],
    subject: "Q4 plan",
    body: "Hi Anna,\nThe plan is attached.",
  })!;
  expect(plan.arguments).toEqual({ draftId: "d1", messageFormat: "FULL_CONTENT" });
  const windowsLine = `${String.fromCharCode(13)}\n`;
  const read = toolReviewCurrentValues(plan, {
    // Gmail reads recipients with their names; the call may send only addresses.
    toRecipients: ['"Anna, Q" <anna@example.com>'],
    ccRecipients: ["boss@example.com"],
    subject: "Q3 plan",
    plaintextBody: `Hi Anna,${windowsLine}The plan is late.${windowsLine}`,
    htmlBody: "<p>Hi Anna,</p>",
    attachments: [{ filename: "plan.pdf", mimeType: "application/pdf" }],
    headers: [{ name: "Reply-To", value: "team@example.com" }],
    sender: "me@example.com",
    contentSha256: "a".repeat(64),
  })!;
  expect(read.before.revision).toBe("a".repeat(64));
  // The draft's subject is a read value: it never names the draft in the title.
  expect(read.subject).toBeUndefined();
  const changes = toolReviewChanges(plan.sent, read.before, read.after);
  expect(rows(changes)).toEqual([
    ["subject", "Q3 plan", "Q4 plan"],
    ["body", "Hi Anna,\nThe plan is late.", "Hi Anna,\nThe plan is attached."],
    ["cc", "boss@example.com", null],
    ["format", "Formatted", "Plain text"],
    ["attachments", "plan.pdf", null],
    ["replyTo", "team@example.com", null],
  ]);
  // The sender isn't compared unless the call sets one.
  expect(changes.find((change) => change.key === "from")).toBeUndefined();
  expect(toolReviewOtherFields(plan.sent, read.before, read.after)).toEqual([]);
  // A new draft (no draft id) reads nothing.
  expect(toolReviewReadPlan(GMAIL_UPDATE_DRAFT_READ, { to: ["a@b.c"], subject: "x" })).toBe(
    undefined,
  );
});

test("a draft body get_draft cut short isn't compared", () => {
  const plan = toolReviewReadPlan(GMAIL_UPDATE_DRAFT_READ, {
    draftId: "d1",
    subject: "Same",
    body: "New body",
  })!;
  const read = toolReviewCurrentValues(plan, {
    subject: "Same",
    plaintextBody: "Cut…",
    contentTruncated: true,
  });
  expect(read?.before.values.body).toBeUndefined();
  expect(toolReviewOtherFields(plan.sent, read?.before, read?.after)).toContain("Body");
});

test("a draft body too long to show still shows when the update removes it", () => {
  const plan = toolReviewReadPlan(GMAIL_UPDATE_DRAFT_READ, { draftId: "d1", subject: "Hi" })!;
  for (const record of [
    { subject: "Hi", plaintextBody: "x".repeat(70_000) },
    // Under the size in characters, over it in bytes.
    { subject: "Hi", plaintextBody: "计划".repeat(12_500) },
    { subject: "Hi", plaintextBody: "Cut…", contentTruncated: true },
  ]) {
    const read = toolReviewCurrentValues(plan, record)!;
    expect(rows(toolReviewChanges(plan.sent, read.before, read.after))).toEqual([
      ["body", GMAIL_BODY_NOT_SHOWN, null],
    ]);
  }
});

test("a draft body or subject carrying a secret still shows when the update removes it", () => {
  const plan = toolReviewReadPlan(GMAIL_UPDATE_DRAFT_READ, { draftId: "d1", to: ["a@b.c"] })!;
  const read = toolReviewCurrentValues(plan, {
    toRecipients: ["a@b.c"],
    subject: "Use Bearer abcdefghijklmnop for it",
    plaintextBody: "Reset here: https://example.com/reset?token=abcdefghijklmnop",
  })!;
  const changes = toolReviewChanges(plan.sent, read.before, read.after);
  expect(rows(changes)).toEqual([
    ["subject", "Hidden", null],
    ["body", "Hidden", null],
  ]);
  expect(JSON.stringify(read)).not.toContain("abcdefghijklmnop");
});

test("Linear's save_issue applies its description patch and label changes", () => {
  const read = knownToolReviewCurrentValueRead("www.Linear.app", "save_issue")!;
  expect(knownToolReviewCurrentValueRead("linear.app", "get_issue")).toBe(undefined);
  expect(knownToolReviewCurrentValueRead(undefined, "save_issue")).toBe(undefined);
  // A new issue has no id to read.
  expect(toolReviewReadPlan(read, { title: "New", team: "ENG" })).toBe(undefined);
  const plan = toolReviewReadPlan(read, {
    id: "ENG-12",
    priority: 1,
    state: "In Progress",
    patch: [{ op: "replace", old_string: "TODO", new_string: "Done" }],
    addLabels: ["Bug"],
  })!;
  expect(plan.arguments.id).toBe("ENG-12");
  const issue = {
    id: "ENG-12",
    title: "Fix it",
    description: "Steps\nTODO",
    priority: { value: 3, name: "Medium" },
    status: "Todo",
    labels: [{ name: "Feature" }],
  };
  const json = toolResultJson({ content: [{ type: "text", text: JSON.stringify(issue) }] });
  const values = toolReviewCurrentValues(plan, json)!;
  expect(rows(toolReviewChanges(plan.sent, values.before, values.after))).toEqual([
    ["priority", "Medium", "Urgent"],
    ["state", "Todo", "In Progress"],
    ["description", "Steps\nTODO", "Steps\nDone"],
    ["labels", "Feature", "Feature\nBug"],
  ]);
  // It names the issue it updates.
  expect(values.subject).toBe("ENG-12");
  expect(toolReviewOtherFields(plan.sent, values.before, values.after)).toEqual([]);
  // A patch that wouldn't apply shows nothing for it.
  const ambiguous = [{ op: "replace", old_string: "a", new_string: "b" }];
  expect(applyLinearContentPatch("a a", ambiguous)).toBe(undefined);
});

test("a Linear value named another way than the issue reads it isn't compared", () => {
  const read = knownToolReviewCurrentValueRead("linear.app", "save_issue")!;
  const plan = toolReviewReadPlan(read, {
    id: "ENG-12",
    assignee: "me",
    state: "started",
    title: "Fixed title",
  })!;
  const values = toolReviewCurrentValues(plan, {
    id: "ENG-12",
    title: "Fix it",
    assignee: "Ann Example",
    status: "In Progress",
  })!;
  // "me" and a state type would read as changes that aren't.
  expect(rows(toolReviewChanges(plan.sent, values.before, values.after))).toEqual([
    ["title", "Fix it", "Fixed title"],
  ]);
  expect(toolReviewOtherFields(plan.sent, values.before, values.after)).toEqual([
    "Assignee",
    "State",
  ]);
});
