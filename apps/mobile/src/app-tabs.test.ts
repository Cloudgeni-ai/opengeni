import { expect, test } from "bun:test";
import {
  APP_TABS,
  tabBarBottomGap,
  tabBarHeight,
  tabBadge,
  tabForPath,
  tabNavigation,
  visibleAppTabs,
  TAB_BAR_HEIGHT,
  TAB_BAR_GAP,
} from "./app-tabs";

test("the bar has Chats, Artifacts, Meetings and Inbox, in that order", () => {
  expect(APP_TABS.map((entry) => entry.label)).toEqual(["Chats", "Artifacts", "Meetings", "Inbox"]);
});

test("each place is found from its screen path", () => {
  expect(tabForPath("/")).toBe("chats");
  expect(tabForPath("/artifacts")).toBe("artifacts");
  expect(tabForPath("/meetings/")).toBe("meetings");
  expect(tabForPath("/inbox")).toBe("inbox");
  // Automations opens from the chats menu, not the bar.
  expect(tabForPath("/automations")).toBeNull();
  expect(tabForPath("/artifact/abc")).toBeNull();
  expect(tabForPath("/session/1")).toBeNull();
});

test("switching places never grows the stack", () => {
  expect(tabNavigation("chats", "chats")).toEqual({ kind: "stay" });
  expect(tabNavigation("chats", "artifacts")).toEqual({ kind: "push", path: "/artifacts" });
  expect(tabNavigation("artifacts", "meetings")).toEqual({ kind: "replace", path: "/meetings" });
  expect(tabNavigation("meetings", "chats")).toEqual({ kind: "home" });
  expect(tabNavigation("inbox", "artifacts")).toEqual({ kind: "replace", path: "/artifacts" });
  expect(tabNavigation(null, "artifacts")).toEqual({
    kind: "home-then-push",
    path: "/artifacts",
  });
  expect(tabNavigation(null, "chats")).toEqual({ kind: "home" });
});

test("the pill sits just above the home indicator, with the content ending above it", () => {
  expect(TAB_BAR_HEIGHT).toBeLessThanOrEqual(60);
  expect(tabBarBottomGap(34)).toBe(22);
  expect(tabBarBottomGap(0)).toBe(10);
  expect(tabBarHeight(34)).toBe(TAB_BAR_GAP + TAB_BAR_HEIGHT + 22);
});

test("Inbox's badge counts what waits, capped at 99+", () => {
  expect(tabBadge(0)).toBeNull();
  expect(tabBadge(3)).toBe("3");
  expect(tabBadge(120)).toBe("99+");
});

test("hidden entries leave the bar, except Chats, the place in use and what needs attention", () => {
  const tabs = (hidden: string[], keep: Partial<Parameters<typeof visibleAppTabs>[1]> = {}) =>
    visibleAppTabs(hidden, {
      current: "chats",
      recording: false,
      inboxWaiting: false,
      ...keep,
    }).map((entry) => entry.tab);
  expect(tabs([])).toEqual(["chats", "artifacts", "meetings", "inbox"]);
  expect(tabs(["artifacts", "meetings", "inbox", "knowledge"])).toEqual(["chats"]);
  expect(tabs(["artifacts"], { current: "artifacts" })).toEqual(APP_TABS.map((e) => e.tab));
  expect(tabs(["meetings", "inbox"], { recording: true, inboxWaiting: true })).toEqual(
    APP_TABS.map((e) => e.tab),
  );
});
