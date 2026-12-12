import { expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";

mock.module("react", () => React);
mock.module("expo-notifications", () => ({
  setNotificationCategoryAsync: async () => undefined,
  setNotificationHandler: () => undefined,
  setBadgeCountAsync: async () => undefined,
  getPresentedNotificationsAsync: async () => [],
  dismissNotificationAsync: async () => undefined,
  getPermissionsAsync: async () => ({ granted: true }),
  scheduleNotificationAsync: async () => "id",
}));
mock.module("expo-application", () => ({}));
mock.module("expo-constants", () => ({ default: {} }));
mock.module("expo-router", () => ({ router: {}, usePathname: () => "/" }));
mock.module("react-native", () => ({ AppState: {}, Linking: {}, Platform: { OS: "android" } }));
mock.module("@/account", () => ({ useAccount: () => ({}), usePickAccount: () => () => {} }));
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

const { markSessionInboxRead, noteChatShown } = await import("./notifications");

function inboxClient() {
  const item = (id: string, kind: string, eventSequence: number | null) => ({
    id,
    sessionId: "c",
    kind,
    unread: true,
    eventSequence,
    sourceKey: id,
  });
  const items = [
    item("seen-reply", "reply", 10),
    item("new-reply", "reply", 20),
    item("old-reply", "reply", null),
    item("new-notice", "notification", 21),
  ];
  const marked: string[] = [];
  const client = {
    listInbox: async () => ({ items, unreadCount: items.length }),
    updateInboxItem: async (id: string) => {
      marked.push(id);
      return {};
    },
  };
  return { client: client as never, marked };
}

test("leaving a chat reads only the replies it showed; one that came while scrolled up stays unread", async () => {
  const screen = {};
  // The reader scrolled up before the reply at 20 arrived: the chat shows through 12.
  noteChatShown(screen, "c", "user:a", 12);
  const { client, marked } = inboxClient();
  await markSessionInboxRead(client, "c", "user:a");
  expect(marked.sort()).toEqual(["old-reply", "seen-reply"]);
  noteChatShown(screen, "c", "user:a", null);
});

test("a chat whose history never showed reads nothing", async () => {
  const { client, marked } = inboxClient();
  await markSessionInboxRead(client, "c", "user:a");
  expect(marked).toEqual([]);
});
