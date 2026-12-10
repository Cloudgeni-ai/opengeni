import { expect, mock, test } from "bun:test";
import type { InboxEntry } from "@opengeni/sdk";
import * as React from "../../../packages/react/node_modules/react";

mock.module("react", () => React);

// What is in the phone's tray, what left it, and what was posted.
let presented: Array<{ request: { identifier: string; content: { data: unknown } } }> = [];
const dismissed: string[] = [];
const posted: Array<{ title: string; body: string; data: unknown }> = [];
mock.module("expo-notifications", () => ({
  setNotificationCategoryAsync: async () => undefined,
  setNotificationHandler: () => undefined,
  setBadgeCountAsync: async () => undefined,
  getPresentedNotificationsAsync: async () => presented,
  dismissNotificationAsync: async (id: string) => {
    dismissed.push(id);
  },
  getPermissionsAsync: async () => ({ granted: true }),
  scheduleNotificationAsync: async (request: {
    content: { title: string; body: string; data: unknown };
  }) => {
    posted.push(request.content);
    return "id";
  },
}));
mock.module("expo-application", () => ({}));
mock.module("expo-constants", () => ({ default: {} }));
mock.module("expo-router", () => ({ router: {}, usePathname: () => "/" }));
mock.module("react-native", () => ({ AppState: {}, Linking: {}, Platform: { OS: "android" } }));
mock.module("@/account", () => ({ useAccount: () => ({}) }));
mock.module("@/app-links", () => ({ appSessionPath: () => "/" }));
mock.module("@/call", () => ({ sharedCallAdapter: {} }));
mock.module("@opengeni/react-native", () => ({
  useFullScreenRings: () => ({}),
  useNativeVoipToken: () => null,
}));
mock.module("@/push-registration", () => ({
  apnsEnvironment: () => "production",
  pushRegistrationIsStale: () => false,
  pushRegistrationProblem: () => null,
}));

const { notifyUnsentMessage, syncInboxBadge } = await import("./notifications");

function shown(identifier: string, data: Record<string, unknown>) {
  return { request: { identifier, content: { data } } };
}

function reply(sessionId: string, unread: boolean): InboxEntry {
  return {
    sessionId,
    kind: "reply",
    unread,
    snoozedUntil: null,
  } as unknown as InboxEntry;
}

test("a reply read on another device leaves the tray when the inbox refreshes", async () => {
  presented = [
    shown("read-elsewhere", { rule: "reply_ready", sessionId: "s1" }),
    shown("still-unread", { rule: "reply_ready", sessionId: "s2" }),
    // Replies kept out of the inbox: nothing says it was read, so it stays.
    shown("no-inbox-item", { rule: "reply_ready", sessionId: "s3" }),
  ];
  dismissed.length = 0;
  await syncInboxBadge({ items: [reply("s1", false), reply("s2", true)] });
  expect(dismissed).toEqual(["read-elsewhere"]);
});

test("a message not sent is named after its chat", async () => {
  posted.length = 0;
  const target = { workspaceId: "w", sessionId: "s", subjectId: "user:a" };
  await notifyUnsentMessage({ ...target, chatTitle: "Deploy plan" });
  await notifyUnsentMessage({ ...target, chatTitle: null });
  expect(posted.map(({ title, body }) => [title, body])).toEqual([
    ["Deploy plan", "Message not sent"],
    ["Message not sent", ""],
  ]);
  // Only ids, never the message's text.
  expect(posted[0]!.data).toEqual({ ...target, unsent: true });
});
