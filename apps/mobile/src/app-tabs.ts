/*
 * The bottom bar's places: Chats (Home), Artifacts, Meetings and Inbox; a
 * place is one entry in APP_TABS. Home stays at the bottom of the stack; another place sits on top
 * of it, and moving between those replaces the top, so the stack never grows
 * from switching. Kept free of React Native so it is tested directly.
 */

export type AppTab = "chats" | "artifacts" | "meetings" | "inbox";

export const APP_TABS: readonly {
  tab: AppTab;
  label: string;
  icon: "message-square" | "panels-top-left" | "audio-lines" | "inbox";
  path: "/" | "/artifacts" | "/meetings" | "/inbox";
}[] = [
  { tab: "chats", label: "Chats", icon: "message-square", path: "/" },
  { tab: "artifacts", label: "Artifacts", icon: "panels-top-left", path: "/artifacts" },
  { tab: "meetings", label: "Meetings", icon: "audio-lines", path: "/meetings" },
  { tab: "inbox", label: "Inbox", icon: "inbox", path: "/inbox" },
];

export type TabNavigation =
  | { kind: "stay" }
  /** Back to Home, closing everything above it. */
  | { kind: "home" }
  /** Open the place above Home (from Home itself). */
  | { kind: "push"; path: string }
  /** Swap the place on top for another (from a place above Home). */
  | { kind: "replace"; path: string }
  /** Close what is open above Home (a menu, a chat), then open the place. */
  | { kind: "home-then-push"; path: string };

/**
 * How to get from where the person is to a place. `from` is the bar's place
 * they are on, or null from elsewhere (the side menu, a chat).
 */
export function tabNavigation(from: AppTab | null, to: AppTab): TabNavigation {
  if (from === to) return { kind: "stay" };
  if (to === "chats") return { kind: "home" };
  const path = APP_TABS.find((entry) => entry.tab === to)!.path;
  if (from === "chats") return { kind: "push", path };
  if (from === null) return { kind: "home-then-push", path };
  return { kind: "replace", path };
}

/** Where a swipe from the left edge may start, in points from the edge. */
export const EDGE_SWIPE_WIDTH = 24;
/** The pill's height: an icon over a small label, with room for the filled highlight. */
export const TAB_BAR_HEIGHT = 56;
/** Page background between the content's end and the pill. */
export const TAB_BAR_GAP = 8;
/** The pill's distance from each side of the screen. */
export const TAB_BAR_SIDE = 20;

/** The badge on Inbox: what waits on the person, capped as iOS does. */
export function tabBadge(waiting: number): string | null {
  if (waiting <= 0) return null;
  return waiting > 99 ? "99+" : String(waiting);
}

/**
 * The bar's places the person keeps: the sidebar layout's hidden entries
 * (docs/sidebar-layout.md, `hiddenNavEntries`) leave Artifacts, Meetings or
 * Inbox out, as on the web's rail. Chats always stays, and so does the place
 * in use, Meetings while it records and Inbox while something waits.
 */
export function visibleAppTabs(
  hidden: readonly string[],
  keep: { current: AppTab; recording: boolean; inboxWaiting: boolean },
): (typeof APP_TABS)[number][] {
  return APP_TABS.filter(
    (entry) =>
      entry.tab === "chats" ||
      entry.tab === keep.current ||
      (entry.tab === "meetings" && keep.recording) ||
      (entry.tab === "inbox" && keep.inboxWaiting) ||
      !hidden.includes(entry.tab),
  );
}
/**
 * The pill's distance from the bottom: just above the home indicator, as in
 * Claude, and a little room on phones without one.
 */
export function tabBarBottomGap(bottomInset: number): number {
  return Math.max(bottomInset - 12, 10);
}

/**
 * The strip the pill takes under a screen's content: a gap, the pill, then the
 * room to the bottom edge. The content ends above it, so nothing sits behind
 * the pill.
 */
export function tabBarHeight(bottomInset: number): number {
  return TAB_BAR_GAP + TAB_BAR_HEIGHT + tabBarBottomGap(bottomInset);
}

/**
 * How tall a keyboard must be for the bar to step aside: half the bar. A
 * shorter strip leaves it partly faded and still tappable; a taller one, such
 * as an iPad hardware keyboard's shortcuts strip, hides it like any keyboard.
 */
export function tabBarStepAsideHeight(bottomInset: number): number {
  return tabBarHeight(bottomInset) / 2;
}

/**
 * The bar's opacity while a keyboard rises over it (iOS, frame by frame): it
 * is gone once the keyboard covers half of it, when it also stops taking
 * taps (`tabBarStepAsideHeight`), and it comes back as a swipe drags the
 * keyboard away.
 */
export function tabBarOpacity(keyboardHeight: number, barHeight: number): number {
  "worklet";
  if (keyboardHeight <= 0) return 1;
  const fadeOver = barHeight / 2;
  if (fadeOver <= 0 || keyboardHeight >= fadeOver) return 0;
  return 1 - keyboardHeight / fadeOver;
}

/**
 * Whether the bar takes its room under a screen. iOS keeps it (the keyboard
 * covers it, so nothing jumps); Android leaves it out while the keyboard is
 * up, so the content and a composer get that room above the keyboard.
 */
export function tabBarInLayout(input: { android: boolean; keyboardShown: boolean }): boolean {
  return !(input.android && input.keyboardShown);
}

/**
 * How far the bottom of a place's content sits from the window's bottom: the
 * bar's strip while it is in the layout, nothing while Android leaves it out.
 * A composer at the bottom of the content measures the keyboard from there.
 */
export function contentBottomOffset(input: {
  android: boolean;
  keyboardShown: boolean;
  bottomInset: number;
}): number {
  return tabBarInLayout(input) ? tabBarHeight(input.bottomInset) : 0;
}
