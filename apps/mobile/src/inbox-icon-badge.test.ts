import { expect, mock, test } from "bun:test";
import type { InboxEntry } from "@opengeni/sdk";
import * as React from "../../../packages/react/node_modules/react";

/*
 * The app icon's number is what waits on the person, read or not: unread
 * notes and replies never add to it.
 */
mock.module("react", () => React);
const badges: number[] = [];
mock.module("expo-notifications", () => ({
  setBadgeCountAsync: async (count: number) => {
    badges.push(count);
    return true;
  },
  getPresentedNotificationsAsync: async () => [],
  setNotificationCategoryAsync: async () => null,
  setNotificationHandler: () => {},
  dismissNotificationAsync: async () => undefined,
}));
mock.module("expo-application", () => ({ applicationId: "ai.opengeni.app" }));
mock.module("expo-constants", () => ({ default: { expoConfig: {} } }));
mock.module("expo-router", () => ({ router: {}, usePathname: () => "/" }));
mock.module("react-native", () => ({ AppState: {}, Linking: {}, Platform: { OS: "ios" } }));
mock.module("@/account", () => ({ useAccount: () => ({}) }));
mock.module("@/app-links", () => ({ appSessionPath: () => "/" }));
mock.module("@/call", () => ({ sharedCallAdapter: () => null }));
mock.module("@opengeni/react-native", () => ({
  useFullScreenRings: () => null,
  useNativeVoipToken: () => null,
}));
const { noteDecisionCards, syncInboxBadge } = await import("./notifications");

const entry = (id: string, kind: InboxEntry["kind"], unread: boolean) =>
  ({ id, kind, sourceKey: id, unread, snoozedUntil: null }) as InboxEntry;

test("the app icon counts what waits on the person; unread updates never add to it", async () => {
  const question = entry("question", "question", true);
  const notes = [entry("note-1", "notification", true), entry("note-2", "notification", true)];
  await syncInboxBadge({ items: [question, ...notes] });
  expect(badges.at(-1)).toBe(1);
  // Reading the question, as opening the Inbox does, keeps it counted.
  await syncInboxBadge({ items: [{ ...question, unread: false }, ...notes] });
  expect(badges.at(-1)).toBe(1);
  // Answered: only unread notes are left, and the icon shows no number.
  await syncInboxBadge({ items: notes, notices: [entry("notice", "notification", true)] });
  expect(badges.at(-1)).toBe(0);
});

test("a question that is a decision card counts once on the app icon", async () => {
  const items = [entry("question", "question", true), entry("goal", "goal_paused", true)];
  noteDecisionCards({ count: 3, waiting: new Set(["question"]), requests: new Set(["question"]) });
  try {
    await syncInboxBadge({ items });
    expect(badges.at(-1)).toBe(4);
  } finally {
    noteDecisionCards(null);
  }
  await syncInboxBadge({ items });
  expect(badges.at(-1)).toBe(2);
});
