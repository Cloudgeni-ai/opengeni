import { expect, test } from "bun:test";
import type { InboxEntry } from "@opengeni/sdk";
import { closedNotifications } from "./inbox-badge";

const item = (sessionId: string, kind: InboxEntry["kind"]) =>
  ({ id: `${sessionId}:${kind}`, sessionId, kind }) as InboxEntry;

test("only the active account's notifications whose item closed leave Notification Center", () => {
  const delivered = [
    { identifier: "answered", data: { sessionId: "s1", subjectId: "user:a", rule: "needs_input" } },
    { identifier: "open", data: { sessionId: "s2", subjectId: "user:a", rule: "agent" } },
    { identifier: "other account", data: { sessionId: "s9", subjectId: "user:b", rule: "agent" } },
    { identifier: "no account", data: { sessionId: "s3", rule: "agent" } },
    { identifier: "reply", data: { sessionId: "s4", subjectId: "user:a", rule: "reply_ready" } },
  ];
  expect(closedNotifications(delivered, [item("s2", "notification")], "user:a")).toEqual([
    "answered",
    "no account",
  ]);
});
