import { expect, test } from "bun:test";
import type { ToolActionReview } from "@opengeni/sdk";
import { toolReviewFields } from "@opengeni/contracts/tool-review-presentation";
import {
  approvalArgumentsText,
  approvalReach,
  approvalReviewOutcome,
  pendingApprovalReview,
  splitRecipients,
} from "../src/approval-review-model";
import type { PendingApproval } from "../src/approvals";
import { createOpenGeniText } from "../src/messages/runtime";

function approval(fields: Partial<PendingApproval>): PendingApproval {
  return { id: "call-1", name: "example_tool", ...fields };
}

test("a title-only review also defers the call's target facts without changing its decisions", () => {
  const call = approval({
    arguments: { cardId: "card-1" },
    raw: { targetFacts: [{ label: "Card", value: "card-1" }] },
  });
  const options = { formatToolName: () => "Move card", approveLabel: "Move" };
  const full = pendingApprovalReview(call, options);
  expect(full.fields[0]?.preview).toBe("card-1");
  const titleOnly = { t: createOpenGeniText(), hasHostFormatter: true };
  expect(pendingApprovalReview(call, { ...options, titleOnly })).toMatchObject({
    title: "Move card",
    fields: [],
    moreFields: 0,
    detailsAvailable: false,
    availableActions: full.availableActions,
  });
});

test("only compact loading prefers a host formatter, and a blank name keeps the runtime title", () => {
  const call = approval({ display: { toolName: "move_card", title: "Move to backlog" } });
  const options = { formatToolName: () => "Flytt kort", approveLabel: "Move" };
  const titleOnly = { t: createOpenGeniText(), hasHostFormatter: true };
  expect(pendingApprovalReview(call, options).title).toBe("Move to backlog");
  expect(pendingApprovalReview(call, { ...options, titleOnly }).title).toBe("Flytt kort");
  expect(
    pendingApprovalReview(call, { ...options, titleOnly, formatToolName: () => " " }).title,
  ).toBe("Move to backlog");
});

test("details show object arguments indented", () => {
  expect(approvalArgumentsText(approval({ arguments: { email: "anna@example.com" } }))).toBe(
    '{\n  "email": "anna@example.com"\n}',
  );
});

test("details decode JSON-encoded arguments once instead of showing an escaped string", () => {
  const text = approvalArgumentsText(
    approval({ arguments: JSON.stringify({ body: { role: "member" } }) }),
  );
  expect(text).toBe('{\n  "body": {\n    "role": "member"\n  }\n}');
  expect(text).not.toContain('\\"');
});

test("details keep text that is not JSON as it came", () => {
  expect(approvalArgumentsText(approval({ arguments: "plain words" }))).toBe("plain words");
});

const t = createOpenGeniText();
function saved(
  toolName: string,
  args: unknown,
  context?: Parameters<typeof toolReviewFields>[1],
): ToolActionReview {
  return {
    version: 1,
    id: "call-1",
    actionDigest: "digest",
    revision: "1",
    status: "pending",
    title: "Send",
    toolName,
    effects: [],
    ...toolReviewFields(args, context, toolName),
    reason: "",
    createdAt: "2026-12-24T00:00:00.000Z",
    updatedAt: "2026-12-24T00:00:00.000Z",
    approveLabel: "Approve action",
    availableActions: ["approve", "reject"],
    detailsAvailable: true,
  } as ToolActionReview;
}
const gmail = (fields: Record<string, string>) =>
  ({
    kind: "gmail",
    email: {
      from: "sam@example.com",
      to: "",
      cc: "",
      bcc: "",
      subject: "",
      textBody: "Hi",
      htmlBody: "",
      contentSha256: "a".repeat(64),
      attachments: [],
      ...fields,
    },
  }) as unknown as Parameters<typeof toolReviewFields>[1];
const lines = (review: ToolActionReview) =>
  approvalReach(review, t).facts.map((fact) => [fact.label, ...fact.values]);

test("recipients split into people, and nobody is dropped", () => {
  expect(splitRecipients('Kari <kari@example.com>, "Berg, Ola" <ola@example.com>')).toEqual([
    "Kari <kari@example.com>",
    '"Berg, Ola" <ola@example.com>',
  ]);
  expect(splitRecipients("Berg, Ola <ola@example.com>; eva@example.com")).toEqual([
    "Berg, Ola <ola@example.com>",
    "eva@example.com",
  ]);
  expect(splitRecipients('"A \\", B" <a@example.com>, b@example.com')).toEqual([
    '"A \\", B" <a@example.com>',
    "b@example.com",
  ]);
  // Text that can't be told apart stays whole, and a trailing name stays listed.
  expect(splitRecipients('"Ola <ola@example.com>, eva@example.com')).toEqual([
    '"Ola <ola@example.com>, eva@example.com',
  ]);
  expect(splitRecipients("eva@example.com, Board")).toEqual(["eva@example.com", "Board"]);
  expect(splitRecipients(" , ")).toEqual([]);
});

test("an email reaches its To, Cc and Bcc, and says its subject", () => {
  const review = saved(
    "send_draft",
    { draftId: "r-1" },
    gmail({
      to: "Kari <kari@example.com>, ola@example.com",
      cc: "board@example.com",
      bcc: "archive@example.com",
      subject: "Lunch",
    }),
  );
  expect(lines(review)).toEqual([
    ["To", "Kari <kari@example.com>", "ola@example.com"],
    ["Cc", "board@example.com"],
    ["Bcc", "archive@example.com"],
    ["Subject", "Lunch"],
  ]);
  expect(approvalReach(review, t).complete).toBe(true);
});

test("a recipient list that was cut names only whole recipients and is not complete", () => {
  const to = Array.from({ length: 400 }, (_, index) => `person${index}@example.com`);
  const review = saved("send_message", {}, gmail({ to: to.join(", "), subject: "Hi" }));
  const { facts, complete } = approvalReach(review, t);
  expect(complete).toBe(false);
  expect(facts[0]!.values.length).toBeGreaterThan(10);
  expect(facts[0]!.values).toEqual(to.slice(0, facts[0]!.values.length));
});

test("a send that names nobody is not complete, and an action that sends nothing is", () => {
  const draft = saved("me_messages_message_send", { path: { "message-id": "AAMk" } });
  expect(approvalReach(draft, t)).toEqual({ facts: [], complete: false });
  const issue = saved("save_issue", { title: "Fix login", team: "Web" });
  expect(approvalReach(issue, t)).toEqual({ facts: [], complete: true });
});

test("a meeting's guests are listed one by one with its title and time", () => {
  const review = saved("create_event", {
    title: "Kickoff",
    start: "2027-01-05T10:00",
    attendees: ["kari@example.com", "ola@example.com"],
  });
  const { facts, complete } = approvalReach(review, t);
  expect(complete).toBe(true);
  expect(facts.find((fact) => fact.people)?.values).toEqual([
    "kari@example.com",
    "ola@example.com",
  ]);
  expect(facts.some((fact) => fact.values.includes("Kickoff"))).toBe(true);
  // More guests than the review names: only their number is known.
  const many = saved("create_event", {
    title: "All hands",
    attendees: Array.from({ length: 9 }, (_, index) => `p${index}@example.com`),
  });
  expect(approvalReach(many, t).complete).toBe(false);
});

test("a meeting's times read as dates in the event's own zone", () => {
  const read = (review: ToolActionReview) =>
    approvalReach(review, t)
      .facts.filter((fact) => !fact.people)
      .map((fact) => fact.values[0]!.replaceAll("\u00a0", " "));
  const times = (args: Record<string, unknown>) =>
    read(saved("create_event", { attendees: ["kari@example.com"], ...args }));
  expect(times({ start: "2027-01-05T10:00", end: "2027-01-05T11:00" })).toEqual([
    "Tue 5 Jan 2027, 10:00",
    "Tue 5 Jan 2027, 11:00",
  ]);
  expect(times({ start: "2027-01-05T10:00", timeZone: "Europe/Oslo" })).toEqual([
    "Tue 5 Jan 2027, 10:00 Oslo time",
  ]);
  // Outlook keeps a zone in each time; a title is never read as one.
  const outlook = {
    body: {
      subject: "2027-01-05",
      start: { dateTime: "2027-01-05T10:00:00", timeZone: "Europe/Oslo" },
      attendees: [{ emailAddress: { address: "kari@example.com" }, type: "required" }],
    },
  };
  const api = { kind: "api" } as Parameters<typeof toolReviewFields>[1];
  expect(read(saved("me_calendar_createevents", outlook, api))).toEqual([
    "2027-01-05",
    "Tue 5 Jan 2027, 10:00 Oslo time",
  ]);
});

test("reading a review settles to what its card can show", () => {
  const review = saved("save_issue", {});
  expect(approvalReviewOutcome("call-1", { review })).toEqual({ kind: "review", review });
  expect(approvalReviewOutcome("other", { review })).toEqual({ kind: "failed" });
  expect(approvalReviewOutcome("call-1", { review: null })).toEqual({ kind: "legacy" });
  expect(
    [404, 401, 403, 500, undefined].map(
      (status) => approvalReviewOutcome("call-1", { status }).kind,
    ),
  ).toEqual(["legacy", "denied", "denied", "failed", "failed"]);
});
