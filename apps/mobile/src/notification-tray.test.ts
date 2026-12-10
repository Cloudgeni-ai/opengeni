import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";

mock.module("react", () => React);

// What was posted.
const posted: Array<{ title: string; body: string; data: unknown }> = [];
mock.module("expo-notifications", () => ({
  setNotificationCategoryAsync: async () => undefined,
  setNotificationHandler: () => undefined,
  setBadgeCountAsync: async () => undefined,
  getPresentedNotificationsAsync: async () => [],
  dismissNotificationAsync: async () => undefined,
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

const { notifyUnsentMessage } = await import("./notifications");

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
