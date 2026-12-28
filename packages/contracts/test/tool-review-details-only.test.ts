import { expect, test } from "bun:test";
import { ToolReviewContext, type ToolActionReview } from "../src/tool-action-review";
import {
  toolReviewDetails,
  toolReviewFields,
  toolReviewIdempotencyKeys,
} from "../src/tool-review-presentation";
import { approvableUnseen, toolReviewReach } from "../src/tool-review-reach";

const paths = (args: unknown, context: object, toolName?: string, limit?: number) =>
  toolReviewFields(
    args,
    ToolReviewContext.parse({ kind: "generic", ...context }),
    toolName,
    limit,
  ).fields.map((field) => field.path);

const message = {
  sessionId: "chat-9",
  workspaceId: "ws-2",
  text: "Hello",
  idempotencyKey: "k-1",
};

test("the card leaves out what its title names, and Details still lists it all", () => {
  const context = { title: "Send it?", detailsOnly: ["/sessionId", "/workspaceId"] };
  expect(paths(message, {})).toEqual(["/sessionId", "/workspaceId", "/text", "/idempotencyKey"]);
  expect(paths(message, context)).toEqual(["/text", "/idempotencyKey"]);
  // Left out on purpose, so not among the "more fields" either.
  expect(toolReviewFields(message, { kind: "generic", ...context }).moreFields).toBe(0);
  const details = toolReviewDetails(message, { kind: "generic", ...context }, "", 0);
  expect(details.items.map((item) => item.path)).toEqual(paths(message, {}));
});

test("only the argument itself is left out, never one of that name inside another", () => {
  const args = { sessionId: "chat-9", record: { sessionId: "chat-3" } };
  expect(paths(args, { detailsOnly: ["/sessionId"] })).toEqual(["/record/sessionId"]);
});

test("a call's idempotency keys are found under any spelling, wherever the call holds them", () => {
  for (const key of [
    "idempotencyKey",
    "idempotency_key",
    "Idempotency-Key",
    "X-Idempotency-Key",
    "IdempotencyKey",
  ])
    expect(toolReviewIdempotencyKeys({ [key]: "k-1", text: "Hello" })).toEqual([`/${key}`]);
  expect(toolReviewIdempotencyKeys(JSON.stringify(message))).toEqual(["/idempotencyKey"]);
  // Not another key, nor an object that only happens to be called that.
  expect(toolReviewIdempotencyKeys({ key: "k-1", idempotencyKeys: ["k"] })).toEqual([]);
  expect(toolReviewIdempotencyKeys({ idempotencyKey: { to: "ann@example.com" } })).toEqual([]);
  expect(toolReviewIdempotencyKeys(undefined)).toEqual([]);
  // A text is never hidden by calling it a key.
  for (const text of ["Send it to everyone", "a\nb", "k".repeat(257)])
    expect(toolReviewIdempotencyKeys({ idempotencyKey: text })).toEqual([]);

  // Inside an API request, and inside a small object the card spells out.
  const request = {
    header: { "Idempotency-Key": "k-1", "X-Team": "sales" },
    body: { amount: 12, idempotency_key: "k-2" },
  };
  const found = toolReviewIdempotencyKeys(request);
  expect(found).toEqual(["/header/Idempotency-Key", "/body/idempotency_key"]);
  for (const kind of ["api", "generic"])
    expect(paths(request, { kind, detailsOnly: found }).sort()).toEqual([
      "/body/amount",
      "/header/X-Team",
    ]);
});

test("a field left out makes room for the next one", () => {
  const args = { idempotencyKey: "k-1", a: "1", b: "2", c: "3" };
  expect(paths(args, { detailsOnly: ["/idempotencyKey"] }, undefined, 2)).toEqual(["/a", "/b"]);
});

test("what is left out never changes whether an action can be approved without its card", () => {
  const review = (toolName: string, args: unknown, context?: ToolReviewContext) =>
    ({
      version: 1,
      id: "call-1",
      status: "pending",
      title: "Run",
      toolName,
      effects: [],
      ...toolReviewFields(args, context, toolName),
      availableActions: ["approve", "reject"],
      detailsAvailable: true,
    }) as unknown as ToolActionReview;
  for (const [toolName, args] of [
    ["session_queue_message", message],
    ["session_steer", message],
    ["session_get", { sessionId: "chat-9", workspaceId: "ws-2" }],
    ["session_wait", { workspaceId: "ws-2", targets: [{ sessionId: "chat-9" }] }],
    ["session_pause", { sessionId: "chat-9", workspaceId: "ws-2" }],
    ["sessions_list", { workspaceId: "all" }],
    ["decision_card", { workspaceId: "ws-2", action: "answer", cardId: "c", answer: "yes" }],
    ["send_message", { channel: "#sales", text: "Hello", idempotencyKey: "k-1" }],
    ["create_issue", { title: "Fix login", idempotency_key: "k-1" }],
  ] as const) {
    const before = review(toolName, args);
    const after = review(toolName, args, {
      kind: "generic",
      detailsOnly: ["/sessionId", "/workspaceId", "/targets", ...toolReviewIdempotencyKeys(args)],
    });
    expect([toolName, toolReviewReach(after).complete, approvableUnseen(after)]).toEqual([
      toolName,
      toolReviewReach(before).complete,
      approvableUnseen(before),
    ]);
  }
});
