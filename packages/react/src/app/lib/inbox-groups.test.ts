import { describe, expect, test } from "bun:test";
import type { InboxEntry, InboxItem } from "@opengeni/sdk";

import { groupInboxNotes, inboxNoteGroupKey } from "./inbox-groups";

const DAY = 86_400_000;
const base = Date.parse("2026-12-09T08:00:00Z");

function note(index: number, fields: Partial<InboxItem> = {}): InboxItem {
  const at = new Date(base - index * DAY).toISOString();
  return {
    id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
    workspaceId: "w1",
    // Each run of the schedule posts from a chat of its own.
    sessionId: `run-${index}`,
    sessionTitle: "Daily abuse check",
    kind: "notification",
    sourceKey: `abuse-${index}`,
    title: "No abuse found",
    subtitle: "",
    body: "Checked 412 new accounts.",
    facts: [],
    link: null,
    eventSequence: null,
    choices: [],
    urgency: "normal",
    status: "open",
    unread: false,
    snoozedUntil: null,
    createdAt: at,
    updatedAt: at,
    resolvedAt: null,
    ...fields,
  };
}

describe("groupInboxNotes", () => {
  test("a schedule's daily notes from fourteen run chats are one row, in the list's order", () => {
    const daily = Array.from({ length: 14 }, (_, index) => note(index + 1));
    const other = note(0, { sessionId: "research", sessionTitle: "Research", title: "Ready" });
    const groups = groupInboxNotes([other, ...[...daily].reverse()]);
    expect(groups.map((group) => group.notes.length)).toEqual([1, 14]);
    expect(groups[0]!.latest.id).toBe(other.id);
    // Inside the row, newest posted first.
    expect(groups[1]!.latest.id).toBe(daily[0]!.id);
    expect(groups[1]!.notes.map((each) => each.id)).toEqual(daily.map((each) => each.id));
  });

  test("snoozing or reading touches every note, and the newest posted still stands for the row", () => {
    const later = new Date(base + DAY).toISOString();
    // The server stamps each attention write: here the older notes were written last.
    const daily = Array.from({ length: 8 }, (_, index) =>
      note(index + 1, index >= 6 ? { updatedAt: later } : {}),
    );
    const [group] = groupInboxNotes(daily);
    expect(group!.latest.id).toBe(daily[0]!.id);
  });

  test("a note reposted under its stable key stands for its chat's row", () => {
    // One chat posts progress (seq 10), then a summary (seq 20), then reposts the
    // progress note in place as "10 of 10 done" (seq 30, created when first posted).
    const progress = note(3, { sessionId: "run", title: "10 of 10 done", eventSequence: 30 });
    const summary = note(2, { sessionId: "run", title: "Summary", eventSequence: 20 });
    const [row] = groupInboxNotes([summary, progress]);
    expect(row!.latest.title).toBe("10 of 10 done");
    expect(row!.notes.map((each) => each.title)).toEqual(["10 of 10 done", "Summary"]);
    // Sequences of different chats are never compared: there the newest created stands.
    const other = note(1, { sessionId: "next-run", title: "Next run", eventSequence: 5 });
    expect(groupInboxNotes([summary, progress, other])[0]!.latest.title).toBe("Next run");
  });

  test("apart keeps otherwise joined notes in separate rows", () => {
    const soon = "2026-12-09T10:00:00.000Z";
    const tomorrow = "2026-12-10T07:00:00.000Z";
    const groups = groupInboxNotes(
      [
        note(1, { snoozedUntil: soon }),
        note(2, { snoozedUntil: tomorrow }),
        note(3, { snoozedUntil: tomorrow }),
      ],
      { apart: (item) => item.snoozedUntil ?? "" },
    );
    expect(groups.map((group) => group.notes.length)).toEqual([1, 2]);
  });

  test("several notes from one untitled chat join; another untitled chat stays apart", () => {
    const groups = groupInboxNotes([
      note(1, { sessionId: "a", sessionTitle: null }),
      note(2, { sessionId: "a", sessionTitle: "  " }),
      note(3, { sessionId: "b", sessionTitle: null }),
    ]);
    expect(groups.map((group) => group.notes.map((each) => each.sessionId))).toEqual([
      ["a", "a"],
      ["b"],
    ]);
  });

  test("workspace, sender, urgency and private chats keep rows apart", () => {
    const groups = groupInboxNotes([
      note(1),
      note(2, { workspaceId: "w2" }),
      note(3, { sender: { subjectId: "user:kari", label: "Kari" } }),
      note(4, { urgency: "time_sensitive" }),
      note(5, { sessionAvailable: false }),
      note(6),
    ]);
    expect(groups.map((group) => group.notes.length)).toEqual([2, 1, 1, 1, 1]);
  });

  test('chats still called "New conversation" are different chats, each its own row', () => {
    const groups = groupInboxNotes([
      note(1, { sessionTitle: "New conversation" }),
      note(2, { sessionTitle: "New conversation" }),
      note(3, { sessionTitle: "New conversation", sessionId: "run-1" }),
    ]);
    expect(groups.map((group) => group.notes.length)).toEqual([2, 1]);
    expect(groups[0]!.notes.map((each) => each.sessionId)).toEqual(["run-1", "run-1"]);
  });

  test("only agents' notes group: other kinds, notices and connection cards stand alone", () => {
    const items: InboxEntry[] = [
      note(1, { kind: "question", sourceKey: "q1" }),
      note(2, { kind: "question", sourceKey: "q2" }),
      note(3, { kind: "reply" }),
      note(4, { kind: "reply" }),
      note(5, { sourceKey: "connection-card:abc" }),
      note(6, { sourceKey: "connection-card:def" }),
      {
        ...note(7),
        kind: "notification",
        sessionId: null,
        link: { url: "/settings", label: "Open" },
      },
      {
        ...note(8),
        kind: "notification",
        sessionId: null,
        link: { url: "/settings", label: "Open" },
      },
    ];
    expect(groupInboxNotes(items).every((group) => group.notes.length === 1)).toBe(true);
    expect(new Set(items.map(inboxNoteGroupKey)).size).toBe(items.length);
  });
});
