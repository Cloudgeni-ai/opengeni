import { expect, test } from "bun:test";
import { createOpenGeniText } from "@opengeni/react/messages";
import type { InboxItem } from "@opengeni/sdk";

import { inboxRowMeta, inboxRowSpokenLabel, inboxRowWhen } from "../src/timeline/inbox-row-text";

const t = createOpenGeniText();
// Local noon, so a snooze a couple of hours later is still today in any time zone.
const now = new Date(2026, 11, 9, 12).getTime();
const nineMinutesAgo = new Date(now - 9 * 60_000).toISOString();

function item(overrides: Partial<InboxItem> = {}): InboxItem {
  return {
    id: "i1",
    workspaceId: "w1",
    sessionId: "s1",
    sessionTitle: "Fix the deploy",
    kind: "question",
    sourceKey: "q1",
    title: "Which region?",
    subtitle: "",
    body: "",
    facts: [],
    link: null,
    eventSequence: null,
    choices: [],
    serverQuestion: null,
    urgency: "normal",
    status: "open",
    unread: true,
    snoozedUntil: null,
    createdAt: nineMinutesAgo,
    updatedAt: nineMinutesAgo,
    resolvedAt: null,
    ...overrides,
  };
}

test("the row's time beside the title is short, like Mail", () => {
  expect(inboxRowWhen(t, item(), { short: true, now })).toBe("9m");
  expect(inboxRowWhen(t, item(), { now })).not.toBe("9m");
});

test("a snoozed row's time stays short beside the title; VoiceOver hears Until", () => {
  const later = new Date(now + 2 * 3_600_000);
  const snoozed = item({ snoozedUntil: later.toISOString() });
  const time = later.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" });
  expect(inboxRowWhen(t, snoozed, { short: true, now })).toBe(time);
  expect(inboxRowWhen(t, snoozed, { now })).toBe(`Until ${time}`);
  const nextWeek = new Date(now + 3 * 86_400_000);
  const away = item({ snoozedUntil: nextWeek.toISOString() });
  expect(inboxRowWhen(t, away, { short: true, now })).not.toContain("Until");
  expect(inboxRowWhen(t, away, { now })).toContain("Until");
});

test("the meta line drops the type words the icon and section already show", () => {
  for (const kind of ["question", "reply", "approval"] as const) {
    const meta = inboxRowMeta(t, item({ kind }));
    expect(meta).toBe("Fix the deploy");
    expect(meta).not.toContain(t(`native.timeline.inbox.${kind}`));
  }
  // An approval's body says where it acts.
  expect(inboxRowMeta(t, item({ kind: "approval", body: "Gmail" }))).toBe("Gmail · Fix the deploy");
});

test("a reply titled like its chat doesn't say the title twice", () => {
  expect(inboxRowMeta(t, item({ kind: "reply", title: "Fix the deploy" }))).toBe("");
  expect(inboxRowMeta(t, item({ kind: "reply", title: "Fix the deploy" }), "Ops")).toBe("Ops");
});

test("VoiceOver still hears the kind of item", () => {
  const question = item();
  expect(
    inboxRowSpokenLabel(t, question, inboxRowMeta(t, question), inboxRowWhen(t, question, { now })),
  ).toBe(`Which region?, Question, Fix the deploy, ${inboxRowWhen(t, question, { now })}`);
  const reply = item({ kind: "reply", title: "Fix the deploy" });
  expect(inboxRowSpokenLabel(t, reply, inboxRowMeta(t, reply), "")).toBe("Fix the deploy, Reply");
});
