import { describe, expect, mock, test } from "bun:test";
import * as React from "../../../packages/react/node_modules/react";
import type { PushData } from "./notifications";

mock.module("react", () => React);

// What was posted.
const posted: Array<{ title: string; body: string; data: unknown }> = [];
// What Notification Center lists, and what the app dismissed from it.
let presentedNow: () => Promise<unknown[]> = async () => [];
const dismissed: string[] = [];
mock.module("expo-notifications", () => ({
  setNotificationCategoryAsync: async () => undefined,
  setNotificationHandler: () => undefined,
  setBadgeCountAsync: async () => undefined,
  getPresentedNotificationsAsync: () => presentedNow(),
  dismissNotificationAsync: async (identifier: string) => {
    dismissed.push(identifier);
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

const {
  actOnNotification,
  keptForChatOnScreen,
  noteChatOnScreen,
  notifyUnsentMessage,
  noteChatShown,
  pushPresentation,
  shownThroughFor,
} = await import("./notifications");

test("the chat on screen keeps a reply notice the inbox calls read until it shows the reply", () => {
  const screen = {};
  const reply = { sessionId: "c", rule: "reply_ready" as const, sequence: 20 };
  // Opened, still loading: the inbox read on opening does not close it.
  expect(keptForChatOnScreen(reply, "c")).toBe(true);
  // Showing older messages only (the reply arrived while scrolled up).
  noteChatShown(screen, "c", null, 19);
  expect(keptForChatOnScreen(reply, "c")).toBe(true);
  // The reply is on screen.
  noteChatShown(screen, "c", null, 20);
  expect(keptForChatOnScreen(reply, "c")).toBe(false);
  noteChatShown(screen, "c", null, null);
  // Read elsewhere while another chat is on screen: the inbox closes it.
  expect(keptForChatOnScreen(reply, "other")).toBe(false);
  expect(keptForChatOnScreen(reply, null)).toBe(false);
});

test("a chat open as one account leaves another account's notices for it alone", () => {
  const screen = {};
  noteChatShown(screen, "shared", "user:a", 30);
  const forA = {
    sessionId: "shared",
    subjectId: "user:a",
    rule: "reply_ready" as const,
    sequence: 20,
  };
  const unsentForA = { sessionId: "shared", subjectId: "user:a", unsent: true };
  // Open as B: A's reply and unsent notices are not about this screen.
  expect(pushPresentation(forA, "shared", true, 30, "user:b")).toMatchObject({
    shouldShowBanner: true,
    shouldShowList: true,
  });
  expect(pushPresentation(unsentForA, "shared", true, 30, "user:b").shouldShowList).toBe(true);
  expect(keptForChatOnScreen(forA, "shared", "user:b")).toBe(false);
  // Open as A, the same notices are read there.
  expect(pushPresentation(forA, "shared", true, 30, "user:a")).toMatchObject({
    shouldShowBanner: false,
    shouldShowList: false,
  });
  expect(pushPresentation(unsentForA, "shared", true, 30, "user:a").shouldShowList).toBe(false);
  noteChatShown(screen, "shared", "user:a", null);
});

test("a dismissal under way when another account opens the chat leaves its notices", async () => {
  const presented = (identifier: string, subjectId: string | undefined) => ({
    request: {
      identifier,
      content: { data: { sessionId: "shared", subjectId, rule: "reply_ready", sequence: 20 } },
    },
  });
  const tray = [presented("for-a", "user:a"), presented("for-b", "user:b")];
  const listing = () => {
    let list!: () => void;
    presentedNow = () =>
      new Promise((resolve) => {
        list = () => resolve(tray);
      });
    return () => list();
  };
  const screen = {};
  dismissed.length = 0;
  // Open as A, showing the reply: A's notice goes.
  noteChatOnScreen("shared", "user:a");
  let list = listing();
  noteChatShown(screen, "shared", "user:a", 30);
  list();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(dismissed).toEqual(["for-a"]);
  // B comes on screen while A's dismissal is still reading the tray:
  // what A has read dismisses none of B's notices.
  dismissed.length = 0;
  list = listing();
  noteChatShown(screen, "shared", "user:a", 31);
  noteChatOnScreen("shared", "user:b");
  list();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(dismissed).toEqual([]);
  // Until A's screen closes, its position stays A's: B's reply arriving
  // now is not shown on B's screen, so it stays listed and kept.
  const forB = tray[1]!.request.content.data as PushData;
  expect(shownThroughFor("shared", "user:b")).toBeNull();
  expect(
    pushPresentation(forB, "shared", true, shownThroughFor("shared", "user:b"), "user:b")
      .shouldShowList,
  ).toBe(true);
  expect(keptForChatOnScreen(forB, "shared", "user:b")).toBe(true);
  // B's own screen, once it shows the reply, reads it.
  const screenB = {};
  list = listing();
  noteChatShown(screenB, "shared", "user:b", 31);
  list();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(dismissed).toEqual(["for-b"]);
  noteChatShown(screenB, "shared", "user:b", null);
  noteChatShown(screen, "shared", "user:a", null);
  noteChatOnScreen(null, null);
  presentedNow = async () => [];
});

test("stacked chat screens each keep how far they show; closing one leaves the other's", () => {
  const parent = {};
  const subAgent = {};
  noteChatShown(parent, "a", null, 10);
  noteChatShown(subAgent, "b", null, 4);
  noteChatShown(parent, "a", null, 12);
  noteChatShown(subAgent, "b", null, 5);
  expect([shownThroughFor("a", null), shownThroughFor("b", null)]).toEqual([12, 5]);
  // Back from the sub-agent: the parent still shows its answer.
  noteChatShown(subAgent, "b", null, null);
  expect([shownThroughFor("a", null), shownThroughFor("b", null)]).toEqual([12, null]);
  noteChatShown(parent, "a", null, null);
  expect(shownThroughFor("a", null)).toBeNull();
});

test("a push for the chat on screen is quiet; only one that chat shows leaves the list", () => {
  const shown = (
    rule: PushData["rule"],
    onScreen: string | null,
    active: boolean,
    shownThrough: number | null = 10,
  ) => {
    const { shouldShowBanner, shouldShowList } = pushPresentation(
      { sessionId: "s", rule, sequence: 10 },
      onScreen,
      active,
      shownThrough,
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
  // The chat is still loading, failed to load, or has not reached the
  // answer yet: the reply stays listed.
  expect(shown("reply_ready", "s", true, null)).toEqual([false, true]);
  expect(shown("reply_ready", "s", true, 9)).toEqual([false, true]);
  // A message this phone could not send shows in the chat from the device.
  expect(pushPresentation({ sessionId: "s", unsent: true }, "s", true, null).shouldShowList).toBe(
    false,
  );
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

describe("Approve on the lock screen", () => {
  const field = (path: string, label: string, preview: string) => ({
    path,
    label,
    preview,
    truncated: false,
  });
  // The server says which tools it knows (`knownHarmless`).
  const review = (toolName: string, fields: unknown[] = [], knownHarmless = true) => ({
    status: "pending",
    availableActions: ["approve", "reject"],
    toolName,
    fields,
    moreFields: 0,
    ...(knownHarmless ? { knownHarmless } : {}),
  });
  async function press(action: string, read: () => Promise<unknown>) {
    const decisions: unknown[] = [];
    const client = {
      listInbox: async () => ({
        items: [{ kind: "approval", workspaceId: "w", sessionId: "s", sourceKey: "a1" }],
      }),
      getToolActionReview: read,
      sendApprovalDecision: async (_workspaceId: string, _sessionId: string, input: unknown) => {
        decisions.push(input);
      },
    };
    const settled = await actOnNotification(client as never, { sessionId: "s" }, action, undefined);
    return { settled, decisions };
  }
  const email = async () => review("gmail_send_message", [field("/to", "To", "kari@example.com")]);

  test("an email opens the chat, which shows who gets it", async () => {
    expect(await press("og.approve", email)).toEqual({ settled: false, decisions: [] });
  });

  test("an action whose details can't be read opens the chat", async () => {
    const refused = async () => {
      throw Object.assign(new Error("not found"), { status: 404 });
    };
    expect(await press("og.approve", refused)).toEqual({ settled: false, decisions: [] });
  });

  test("an action that reaches nobody is approved in place", async () => {
    const run = async () => review("create_label", [field("/name", "Name", "Receipts")]);
    expect(await press("og.approve", run)).toEqual({
      settled: true,
      decisions: [{ approvalId: "a1", decision: "approve" }],
    });
  });

  test("a known tool that names a person opens the chat", async () => {
    const draft = async () => review("create_draft", [field("/to", "To", "kari@example.com")]);
    expect(await press("og.approve", draft)).toEqual({ settled: false, decisions: [] });
  });

  test("a tool the server doesn't know opens the chat, which shows what it does", async () => {
    for (const toolName of ["launch_campaign", "transfer_funds", "create_label"]) {
      const run = async () => review(toolName, [field("/id", "ID", "1")], false);
      expect(await press("og.approve", run)).toEqual({ settled: false, decisions: [] });
    }
  });

  test("Deny always works in place", async () => {
    expect(await press("og.deny", email)).toEqual({
      settled: true,
      decisions: [{ approvalId: "a1", decision: "reject" }],
    });
  });
});

test("Approve on a notification opens the app when that email was changed there and not sent", async () => {
  const sent: unknown[] = [];
  const client = {
    listInbox: async () => ({
      items: [{ sessionId: "chat", workspaceId: "team", kind: "approval", sourceKey: "email" }],
    }),
    // A draft nobody is named in yet: saving it reaches nobody.
    getToolActionReview: async () => ({
      id: "email",
      status: "pending",
      availableActions: ["approve", "reject"],
      toolName: "create_draft",
      fields: [{ path: "/$email/textBody", label: "Message", preview: "Hi", truncated: false }],
      moreFields: 0,
      knownHarmless: true,
    }),
    sendApprovalDecision: async (...decision: unknown[]) => void sent.push(decision[2]),
  } as unknown as Parameters<typeof actOnNotification>[0];
  const press = (action: string, unsent?: Parameters<typeof actOnNotification>[4]) =>
    actOnNotification(client, { sessionId: "chat" } as PushData, action, undefined, unsent);
  const changed = () => ({
    ok: true as const,
    edits: { actionDigest: "digest", fields: { body: [{ text: "Mine" }] } },
  });
  const unusable = () => ({ ok: false as const, problem: { code: "no_recipient" as const } });
  expect(await press("og.approve", changed)).toBe(false);
  expect(await press("og.approve", unusable)).toBe(false);
  expect(sent).toEqual([]);
  // Declining needs no version, and an email nobody changed is approved in place.
  expect(await press("og.deny", changed)).toBe(true);
  expect(await press("og.approve")).toBe(true);
  expect(sent).toEqual([
    { approvalId: "email", decision: "reject" },
    { approvalId: "email", decision: "approve" },
  ]);
});
