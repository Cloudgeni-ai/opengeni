import { expect, test } from "bun:test";
import {
  APP_TABS,
  contentBottomOffset,
  tabBarBottomGap,
  tabBarHeight,
  tabBarInLayout,
  tabBarOpacity,
  tabBarStepAsideHeight,
  tabBadge,
  tabNavigation,
  visibleAppTabs,
  TAB_BAR_HEIGHT,
  TAB_BAR_GAP,
} from "./app-tabs";

test("the bar has Chats, Artifacts, Meetings and Inbox, in that order", () => {
  expect(APP_TABS.map((entry) => entry.label)).toEqual(["Chats", "Artifacts", "Meetings", "Inbox"]);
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

test("the bar fades out as the keyboard rises over it and is gone by half its height", () => {
  const bar = tabBarHeight(34);
  expect(tabBarOpacity(0, bar)).toBe(1);
  expect(tabBarOpacity(bar / 4, bar)).toBeCloseTo(0.5);
  expect(tabBarOpacity(bar / 2, bar)).toBe(0);
  expect(tabBarOpacity(336, bar)).toBe(0);
  // An iPad hardware keyboard's shortcuts strip (about 55pt) hides it fully.
  expect(tabBarOpacity(55, bar)).toBe(0);
  // A negative height mid-animation leaves the bar as it was.
  expect(tabBarOpacity(-4, bar)).toBe(1);
});

test("the bar stops taking taps exactly when it has faded out", () => {
  for (const inset of [0, 24, 34]) {
    const bar = tabBarHeight(inset);
    const stepAside = tabBarStepAsideHeight(inset);
    expect(tabBarOpacity(stepAside, bar)).toBe(0);
    expect(tabBarOpacity(stepAside - 1, bar)).toBeGreaterThan(0);
  }
  expect(tabBarStepAsideHeight(34)).toBe(tabBarHeight(34) / 2);
});

test("Android leaves the bar out while the keyboard is up; iOS keeps its room", () => {
  expect(tabBarInLayout({ android: true, keyboardShown: true })).toBe(false);
  expect(tabBarInLayout({ android: true, keyboardShown: false })).toBe(true);
  expect(tabBarInLayout({ android: false, keyboardShown: true })).toBe(true);
  expect(contentBottomOffset({ android: true, keyboardShown: true, bottomInset: 24 })).toBe(0);
  expect(contentBottomOffset({ android: true, keyboardShown: false, bottomInset: 24 })).toBe(
    tabBarHeight(24),
  );
  expect(contentBottomOffset({ android: false, keyboardShown: true, bottomInset: 34 })).toBe(
    tabBarHeight(34),
  );
});
