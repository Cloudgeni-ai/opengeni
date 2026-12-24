import { expect, test } from "bun:test";
import type { InboxEntry } from "@opengeni/sdk";
import {
  closedNotifications,
  deliveredAtMs,
  deliveryGate,
  notificationTapKey,
} from "./inbox-badge";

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

test("a reply read on another device leaves the tray; an unread one, or one without its item, stays", () => {
  const reply = (identifier: string, sessionId: string) => ({
    identifier,
    date: 1_000,
    data: { sessionId, subjectId: "user:a", rule: "reply_ready" },
  });
  const replyItem = (sessionId: string, unread: boolean) =>
    ({ ...item(sessionId, "reply"), unread }) as InboxEntry;
  expect(
    closedNotifications(
      [reply("read-elsewhere", "s1"), reply("still-unread", "s2"), reply("no-item", "s3")],
      [replyItem("s1", false), replyItem("s2", true)],
      "user:a",
      2_000,
    ),
  ).toEqual(["read-elsewhere"]);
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

test("an alert arriving while its tag is being dismissed shows after the dismissal", async () => {
  let clock = 1_000;
  const gate = deliveryGate(() => clock);
  const events: string[] = [];
  let checked!: () => void;
  const checking = new Promise<void>((resolve) => {
    checked = resolve;
  });
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  // The read began at 2_000; the tray's alert under the tag is older.
  clock = 2_500;
  const dismissal = gate.dismiss(
    "schedule:t",
    2_000,
    async () => {
      checked();
      await held;
      return true;
    },
    async () => {
      events.push("dismissed");
    },
  );
  await checking;
  // The next run's alert reaches the handler after the last check.
  const shown = gate.received("schedule:t").then(() => events.push("shown"));
  release();
  await Promise.all([dismissal, shown]);
  // Its delivery was seen, so the old one stays (the new one replaces it).
  expect(events).toEqual(["shown"]);

  // Seen before the check began: the dismissal goes ahead, then it shows.
  const later = deliveryGate(() => 1_500);
  let go!: () => void;
  const dismissedFirst: string[] = [];
  const run = later.dismiss(
    "schedule:t",
    2_000,
    () =>
      new Promise<boolean>((resolve) => {
        go = () => resolve(true);
      }),
    async () => {
      dismissedFirst.push("dismissed");
    },
  );
  await Bun.sleep(0);
  go();
  await Promise.all([run, later.received("schedule:t").then(() => dismissedFirst.push("shown"))]);
  expect(dismissedFirst).toEqual(["dismissed", "shown"]);
});

test("an identifier the handler saw since the read began is left to the next read", async () => {
  const gate = deliveryGate(() => 3_000);
  await gate.received("schedule:t");
  let dismissed = false;
  expect(
    await gate.dismiss(
      "schedule:t",
      2_000,
      async () => true,
      async () => {
        dismissed = true;
      },
    ),
  ).toBe(false);
  expect(dismissed).toBe(false);
  // A read that began after it judges it.
  expect(
    await gate.dismiss(
      "schedule:t",
      4_000,
      async () => true,
      async () => {
        dismissed = true;
      },
    ),
  ).toBe(true);
  expect(dismissed).toBe(true);
});

test("a thread's older alert goes once a newer one of its thread is shown, each by its own identifier", () => {
  const open = { ...item("run-b", "notification"), thread: { key: "schedule:t" } } as InboxEntry;
  const alert = (
    identifier: string,
    date: number,
    sessionId: string,
    threadOrder: number | undefined,
    subjectId = "user:a",
  ) => ({
    identifier,
    date,
    data: {
      sessionId,
      subjectId,
      rule: "agent",
      thread: "schedule:t",
      ...(threadOrder === undefined ? {} : { threadOrder }),
    },
  });
  const delivered = [
    alert("message-1", 1_000, "run-a", 1),
    alert("message-2", 1_500, "run-b", 2),
    // Another signed-in account's alert of the same thread is its own.
    alert("message-3", 500, "run-a", 0, "user:b"),
  ];
  // The thread is open, so only the older alert goes; the newest stands for it.
  expect(closedNotifications(delivered, [open], "user:a", 2_000)).toEqual(["message-1"]);
  // A newer alert the read can't judge yet still replaces the older one.
  expect(
    closedNotifications(
      [alert("message-1", 1_000, "run-a", 1), alert("message-4", 2_500, "run-c", 4)],
      [open],
      "user:a",
      2_000,
    ),
  ).toEqual(["message-1"]);
  // Pushes can reach the phone out of order: the server's order decides, so
  // the newer note's alert stays even though it arrived first.
  expect(
    closedNotifications(
      [alert("new-recovery", 1_000, "run-b", 2), alert("old-failure", 1_200, "run-a", 1)],
      [open],
      "user:a",
      2_000,
    ),
  ).toEqual(["old-failure"]);
  // Without an order (an older server's alert), neither replaces the other.
  expect(
    closedNotifications(
      [alert("legacy", 1_000, "run-a", undefined), alert("message-2", 1_500, "run-b", 2)],
      [open],
      "user:a",
      2_000,
    ),
  ).toEqual([]);
});

test("a second cleanup of an identifier leaves it to the dismissal in flight", async () => {
  const gate = deliveryGate(() => 1_000);
  const events: string[] = [];
  let finish!: () => void;
  const first = gate.dismiss(
    "schedule:t",
    2_000,
    async () => true,
    () =>
      new Promise<void>((resolve) => {
        events.push("first dismissing");
        finish = () => {
          events.push("first dismissed");
          resolve();
        };
      }),
  );
  await Bun.sleep(0);
  // A second read's cleanup of the same identifier, while the first's
  // native dismissal is still running, does nothing.
  expect(
    await gate.dismiss(
      "schedule:t",
      2_000,
      async () => true,
      async () => {
        events.push("second dismissed");
      },
    ),
  ).toBe(false);
  // A delivery arriving now waits for the first dismissal to finish.
  const shown = gate.received("schedule:t").then(() => events.push("shown"));
  await Bun.sleep(0);
  finish();
  await Promise.all([first, shown]);
  expect(events).toEqual(["first dismissing", "first dismissed", "shown"]);
});

test("a card's alert stays while the card waits, whatever else its chat has open", () => {
  const alert = (identifier: string, cardId: string) => ({
    identifier,
    date: 1_000,
    data: { sessionId: "s1", subjectId: "user:a", rule: "agent", cardId },
  });
  const delivered = [alert("waits", "card-1"), alert("answered", "card-2")];
  const note = [item("s1", "notification")];
  expect(closedNotifications(delivered, note, "user:a", 2_000, new Set(["card-1"]))).toEqual([
    "answered",
  ]);
  // Until the stack has been read, nothing says a card was answered.
  expect(closedNotifications(delivered, [], "user:a", 2_000)).toEqual([]);
  // An alert that came after the read is left to the next one.
  expect(closedNotifications(delivered, [], "user:a", 500, new Set())).toEqual([]);
});
