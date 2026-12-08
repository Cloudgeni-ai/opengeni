import { expect, test } from "bun:test";
import type { InboxEntry } from "@opengeni/sdk";
import { closedNotifications, notificationTapKey } from "./inbox-badge";

const item = (sessionId: string, kind: InboxEntry["kind"]) =>
  ({ id: `${sessionId}:${kind}`, sessionId, kind }) as InboxEntry;

test("a schedule's later alert under the same Android tag opens; a replayed tap does not", () => {
  const handled = new Set<string>();
  const tap = (date: number) => {
    const key = notificationTapKey({ identifier: "schedule:t", date, action: "default" });
    if (handled.has(key)) return false;
    handled.add(key);
    return true;
  };
  expect(tap(1_000)).toBe(true);
  // The same response again, as a remount or a new subscription replays it.
  expect(tap(1_000)).toBe(false);
  // The next run's alert, which replaced it in the tray under the same tag.
  expect(tap(2_000)).toBe(true);
});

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

test("a schedule's alert stays while a silent repeat holds its thread open", () => {
  const current = {
    ...item("run-b", "notification"),
    thread: {
      key: "schedule:t",
      earlierCount: 1,
      earlier: [
        {
          id: "a",
          title: "Report",
          subtitle: "",
          sessionId: "run-a",
          eventSequence: null,
          createdAt: "2026-12-08T09:00:00.000Z",
        },
      ],
    },
  } as InboxEntry;
  const delivered = [
    { identifier: "run a", data: { sessionId: "run-a", rule: "agent", thread: "schedule:t" } },
    // From before pushes carried their thread: found in the thread's history.
    { identifier: "run a, older push", data: { sessionId: "run-a", rule: "agent" } },
    {
      identifier: "other schedule",
      data: { sessionId: "run-x", rule: "agent", thread: "schedule:x" },
    },
  ];
  expect(closedNotifications(delivered, [current], null)).toEqual(["other schedule"]);
  // Once the thread's note is closed too, the alert goes.
  expect(closedNotifications(delivered, [], null)).toEqual([
    "run a",
    "run a, older push",
    "other schedule",
  ]);
});
