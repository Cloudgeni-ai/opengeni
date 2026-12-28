import { describe, expect, test } from "bun:test";
import {
  inboxAttention,
  inboxBadgeCount,
  inboxEntryNeedsYou,
  inboxHasUpdates,
  inboxResponseAttention,
  inboxUrgentNote,
} from "../src/inbox-attention";

const entry = (kind: string, unread: boolean, extra: Record<string, unknown> = {}) => ({
  kind,
  sourceKey: "k",
  unread,
  snoozedUntil: null as string | null,
  ...extra,
});

describe("one count of what the inbox asks of the person", () => {
  test("questions, approvals, paused goals and connection cards need the person; the rest are updates", () => {
    for (const kind of ["question", "approval", "goal_paused"]) {
      expect(inboxEntryNeedsYou({ kind, sourceKey: "x" })).toBe(true);
    }
    expect(inboxEntryNeedsYou({ kind: "notification", sourceKey: "connection-card:github" })).toBe(
      true,
    );
    for (const kind of ["notification", "reply", "failure"]) {
      expect(inboxEntryNeedsYou({ kind, sourceKey: "daily" })).toBe(false);
    }
  });

  test("reading an item does not change what needs the person, only the updates", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    const items = [
      entry("question", true),
      entry("approval", false),
      entry("notification", true),
      entry("notification", false),
      entry("reply", true),
      // Snoozed until later: counted nowhere; snoozed until earlier: awake.
      entry("question", true, { snoozedUntil: "2026-12-08T13:00:00Z" }),
      entry("reply", true, { snoozedUntil: "2026-12-08T11:00:00Z" }),
    ];
    expect(inboxAttention(items, now)).toEqual({ needsYou: 2, updates: 3 });
    const read = items.map((item) => ({ ...item, unread: false }));
    expect(inboxAttention(read, now)).toEqual({ needsYou: 2, updates: 0 });
  });

  test("the server's own answer wins over the local rule", () => {
    expect(inboxAttention([entry("notification", true, { needsYou: true })])).toEqual({
      needsYou: 1,
      updates: 0,
    });
  });

  test("a listed inbox counts its notices too, never billing notices", () => {
    const attention = inboxResponseAttention({
      items: [entry("question", false), entry("reply", true)],
      notices: [entry("notification", true)],
      billingNotifications: [{ read: false }, { read: true }],
    } as Parameters<typeof inboxResponseAttention>[0]);
    expect(attention).toEqual({ needsYou: 1, updates: 2 });
    // An older server's response, without notices or billing.
    expect(inboxResponseAttention({ items: [entry("reply", true)] })).toEqual({
      needsYou: 0,
      updates: 1,
    });
  });

  test("the badge number is only what waits on the person; unread updates are a dot", () => {
    const items = [entry("question", false), entry("reply", true), entry("notification", true)];
    const attention = inboxAttention(items);
    expect(inboxBadgeCount(attention)).toBe(1);
    expect(inboxHasUpdates(attention)).toBe(true);
    // Opening the Inbox reads the updates: the number stays, the dot goes.
    const read = inboxAttention(items.map((item) => ({ ...item, unread: false })));
    expect(inboxBadgeCount(read)).toBe(1);
    expect(inboxHasUpdates(read)).toBe(false);
    // Only updates: a dot, no number.
    const updatesOnly = inboxAttention([entry("notification", true)]);
    expect(inboxBadgeCount(updatesOnly)).toBe(0);
    expect(inboxHasUpdates(updatesOnly)).toBe(true);
  });

  test("the newest unread note that can't wait is the urgent one", () => {
    const now = Date.parse("2026-12-08T12:00:00Z");
    const note = (hour: string, extra: Record<string, unknown> = {}) =>
      entry("notification", true, {
        urgency: "time_sensitive",
        createdAt: `2026-12-08T${hour}:00:00Z`,
        ...extra,
      }) as ReturnType<typeof entry> & { urgency: string; createdAt: string };
    const earlier = note("08");
    const later = note("09");
    expect(inboxUrgentNote([earlier, later, note("10", { urgency: "normal" })], now)).toBe(later);
    expect(inboxUrgentNote([later, earlier], now)).toBe(later);
    // Read, snoozed, or something that needs the person and is counted there.
    expect(
      inboxUrgentNote(
        [
          { ...later, unread: false },
          note("10", { snoozedUntil: "2026-12-08T13:00:00Z" }),
          note("10", { sourceKey: "connection-card:github" }),
          note("10", { kind: "reply" }),
        ],
        now,
      ),
    ).toBeNull();
  });
});
