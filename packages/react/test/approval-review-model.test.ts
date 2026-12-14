import { expect, test } from "bun:test";
import { approvalArgumentsText, pendingApprovalReview } from "../src/approval-review-model";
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
