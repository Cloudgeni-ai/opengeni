import { expect, test } from "bun:test";
import type { InboxEntry } from "@opengeni/sdk";
import { closedNotifications, deliveredAtMs, notificationTapKey } from "./inbox-badge";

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
    {
      identifier: "answered",
      date: 1_000,
      data: { sessionId: "s1", subjectId: "user:a", rule: "needs_input" },
    },
    {
      identifier: "open",
      date: 1_000,
      data: { sessionId: "s2", subjectId: "user:a", rule: "agent" },
    },
    {
      identifier: "other account",
      date: 1_000,
      data: { sessionId: "s9", subjectId: "user:b", rule: "agent" },
    },
    { identifier: "no account", date: 1_000, data: { sessionId: "s3", rule: "agent" } },
    {
      identifier: "reply",
      date: 1_000,
      data: { sessionId: "s4", subjectId: "user:a", rule: "reply_ready" },
    },
  ];
  expect(closedNotifications(delivered, [item("s2", "notification")], "user:a", 2_000)).toEqual([
    "answered",
    "no account",
  ]);
});

test("an alert that arrived after the inbox read was sent stays until a later read", () => {
  // The read went out at 2 000, before the run posted its first note; the
  // note's push reached the phone at 2 500, so the read can't list it.
  const delivered = [
    {
      identifier: "schedule:t",
      date: 2_500,
      data: { sessionId: "run-b", rule: "agent", thread: "schedule:t" },
    },
    { identifier: "withdrawn", date: 1_500, data: { sessionId: "s1", rule: "agent" } },
  ];
  expect(closedNotifications(delivered, [], null, 2_000)).toEqual(["withdrawn"]);
  // A read sent after it arrived and still without its note clears it.
  expect(closedNotifications(delivered, [], null, 3_000)).toEqual(["schedule:t", "withdrawn"]);
});

test("a delivery time iOS reports in seconds compares as milliseconds", () => {
  const readStartedAt = Date.parse("2026-12-09T09:00:00.000Z");
  // Delivered one second after the read was sent, as iOS reports it.
  const ios = deliveredAtMs(readStartedAt / 1000 + 1);
  const android = deliveredAtMs(readStartedAt + 1000);
  expect(ios).toBe(readStartedAt + 1000);
  expect(android).toBe(readStartedAt + 1000);
  const delivered = [
    { identifier: "schedule:t", date: ios, data: { sessionId: "run-b", rule: "agent" } },
  ];
  expect(closedNotifications(delivered, [], null, readStartedAt)).toEqual([]);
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
    {
      identifier: "run a",
      date: 1_000,
      data: { sessionId: "run-a", rule: "agent", thread: "schedule:t" },
    },
    // From before pushes carried their thread: found in the thread's history.
    { identifier: "run a, older push", date: 1_000, data: { sessionId: "run-a", rule: "agent" } },
    {
      identifier: "other schedule",
      date: 1_000,
      data: { sessionId: "run-x", rule: "agent", thread: "schedule:x" },
    },
  ];
  expect(closedNotifications(delivered, [current], null, 2_000)).toEqual(["other schedule"]);
  // Once the thread's note is closed too, the alert goes.
  expect(closedNotifications(delivered, [], null, 2_000)).toEqual([
    "run a",
    "run a, older push",
    "other schedule",
  ]);
});
