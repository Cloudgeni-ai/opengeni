import { expect, mock, test } from "bun:test";
import { inboxAttention, inboxBadgeCount, type InboxEntry } from "@opengeni/sdk";
import * as React from "../../../packages/react/node_modules/react";
import * as JsxDevRuntime from "../../../packages/react/node_modules/react/jsx-dev-runtime";
import * as JsxRuntime from "../../../packages/react/node_modules/react/jsx-runtime";
import { registerDom, renderComponent } from "../../../packages/react/test/render-hook";

/*
 * The tab bar's Inbox shows a number for what waits on the person and a dot,
 * with no number, for unread updates only.
 */
mock.module("react", () => React);
mock.module("react/jsx-dev-runtime", () => JsxDevRuntime);
mock.module("react/jsx-runtime", () => JsxRuntime);
type Style = { width?: number; backgroundColor?: string };
const ReactNative = {
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "ios" },
  StyleSheet: { hairlineWidth: 1 },
  Pressable: (props: { accessibilityLabel: string; onPress: () => void; children: never }) =>
    React.createElement(
      "button",
      { "aria-label": props.accessibilityLabel, onClick: props.onPress },
      props.children,
    ),
  Text: ({ children }: { children: never }) => React.createElement("span", null, children),
  View: ({ style, children }: { style?: Style; children?: never }) =>
    React.createElement(
      "div",
      { "data-dot": style?.width === 8 ? style.backgroundColor : undefined },
      children,
    ),
};
mock.module("react-native", () => ReactNative);
// The package's own copy, which its files take.
mock.module("../../../packages/react-native/node_modules/react-native", () => ReactNative);
const { nativeInboxAttentionCount, nativeInboxHasUpdates } =
  await import("../../../packages/react-native/src/timeline/inbox-state");
mock.module("@opengeni/react-native/timeline", () => ({
  BAR_MAX_FONT_SCALE: 1.2,
  fontStyle: () => ({}),
  Icon: () => null,
  nativeInboxAttentionCount,
  nativeInboxHasUpdates,
  useNativeKeyboardFrame: () => null,
  useNativeTimelineTheme: () => ({
    scheme: "light",
    colors: { danger: "danger", "status-waiting": "waiting" },
  }),
}));
mock.module("expo-haptics", () => ({ selectionAsync: async () => {} }));
const closed: unknown[] = [];
mock.module("expo-router", () => ({
  router: {},
  useFocusEffect: () => {},
  useNavigation: () => ({
    dispatch: (action: (pages: { key: string }) => unknown) =>
      closed.push(action({ key: "pages" })),
  }),
}));
mock.module("react-native-gesture-handler", () => ({ GestureDetector: () => null }));
mock.module("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
mock.module("react-native-reanimated", () => ({
  default: {
    View: ({ children }: { children?: never }) => React.createElement("div", null, children),
  },
  useAnimatedReaction: () => {},
  useAnimatedStyle: () => ({}),
}));
mock.module("react-native-worklets", () => ({ scheduleOnRN: () => {} }));
mock.module("@/keyboard-frame", () => ({ useKeyboardShown: () => false }));
let items: InboxEntry[] = [];
let cardsWaiting = 0;
mock.module("@/inbox-store", () => ({
  useAppInbox: () => ({ data: { items, notices: [] }, refresh: async () => {} }),
  useInboxAttention: () => cardsWaiting + inboxBadgeCount(inboxAttention(items)),
}));
mock.module("@/meetings", () => ({ isCapturing: () => false, useMeetingRecorder: () => null }));
mock.module("@/navigation", () => ({ dismissToHome: () => {} }));
mock.module("@/sessions-drawer", () => ({
  drawerEdgeSwipe: () => null,
  openSessionsDrawer: () => void (menus += 1),
}));
let menus = 0;
let overSheet = false;
mock.module("@/over-sheet", () => ({ useOverSheet: () => overSheet }));
let hidden: string[] = [];
mock.module("@/use-sidebar-layout", () => ({ useSidebarHiddenEntries: () => hidden }));
const { AppTabBar, TabCornerButton } = await import("./app-tab-bar");
registerDom();

const entry = (id: string, kind: InboxEntry["kind"], unread: boolean) =>
  ({ id, kind, sourceKey: id, unread, snoozedUntil: null, status: "open" }) as InboxEntry;

test("Inbox shows a number for what waits on the person and a dot for unread updates", async () => {
  const notes = [entry("note-1", "notification", true), entry("note-2", "notification", true)];
  items = [entry("question", "question", false), ...notes];
  const tree = () => React.createElement(AppTabBar, { current: "chats" });
  const view = await renderComponent(tree());
  const inbox = () => view.container.querySelector('button[aria-label^="Inbox"]')!;
  try {
    // A read question and two unread notes: 1, not 3, and no dot.
    expect(inbox().getAttribute("aria-label")).toBe("Inbox, 1 waiting");
    expect(inbox().textContent).toContain("1");
    expect(inbox().querySelector("[data-dot]")).toBeNull();

    // Only unread notes: a dot and no number.
    items = notes;
    await view.rerender(tree());
    expect(inbox().getAttribute("aria-label")).toBe("Inbox, new changes");
    expect(inbox().querySelector("[data-dot]")?.getAttribute("data-dot")).toBe("waiting");
    expect(inbox().textContent).toBe("Inbox");

    // Nothing unread: neither.
    items = notes.map((note) => ({ ...note, unread: false }));
    await view.rerender(tree());
    expect(inbox().getAttribute("aria-label")).toBe("Inbox");
    expect(inbox().querySelector("[data-dot]")).toBeNull();
  } finally {
    await view.unmount();
  }
});

test("a hidden Inbox comes back for an unread note, with its dot, and leaves once it is read", async () => {
  hidden = ["inbox"];
  const note = entry("note-1", "notification", true);
  items = [note];
  const tree = () => React.createElement(AppTabBar, { current: "chats" });
  const view = await renderComponent(tree());
  const inbox = () => view.container.querySelector('button[aria-label^="Inbox"]');
  try {
    expect(inbox()?.getAttribute("aria-label")).toBe("Inbox, new changes");
    expect(inbox()?.querySelector("[data-dot]")?.getAttribute("data-dot")).toBe("waiting");

    items = [{ ...note, unread: false }];
    await view.rerender(tree());
    expect(inbox()).toBeNull();
  } finally {
    hidden = [];
    await view.unmount();
  }
});

test("a place's corner opens the chats menu, and over a sheet, which hides that menu, closes the place", async () => {
  const view = await renderComponent(React.createElement(TabCornerButton));
  const press = () => view.container.querySelector("button")!.click();
  try {
    expect(view.container.querySelector("button")!.getAttribute("aria-label")).toBe("Open chats");
    press();
    expect([menus, closed]).toEqual([1, []]);

    overSheet = true;
    await view.rerender(React.createElement(TabCornerButton));
    expect(view.container.querySelector("button")!.getAttribute("aria-label")).toBe("Close");
    press();
    expect([menus, closed]).toEqual([1, [{ type: "GO_BACK", target: "pages" }]]);
  } finally {
    overSheet = false;
    await view.unmount();
  }
});
