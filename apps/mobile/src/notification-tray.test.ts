import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import type { PushData } from "./notifications";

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

const { notifyUnsentMessage, pushPresentation } = await import("./notifications");

test("a push for the chat on screen is quiet; only one that chat reads leaves the list", () => {
  const shown = (rule: PushData["rule"], onScreen: string | null, active: boolean) => {
    const { shouldShowBanner, shouldShowList } = pushPresentation(
      { sessionId: "s", rule },
      onScreen,
      active,
    );
    return [shouldShowBanner, shouldShowList];
  };
  // Another chat: shown as usual.
  expect(shown("reply_ready", "other", true)).toEqual([true, true]);
  // The chat on screen, app in front: a reply or failure is read there.
  expect(shown("reply_ready", "s", true)).toEqual([false, false]);
  expect(shown("failed", "s", true)).toEqual([false, false]);
  // A question or an agent asking for the person stays listed.
  expect(shown("needs_input", "s", true)).toEqual([false, true]);
  expect(shown("agent", "s", true)).toEqual([false, true]);
  // Not in front: nobody is looking at the chat, so it stays listed.
  expect(shown("reply_ready", "s", false)).toEqual([false, true]);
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
