// Which page target a pane's own request target (lib/pane-ui-events.tsx) sits
// on, so state kept per app (a pending composer focus) is shared by its panes.
// Kept apart from ui-events, which every page loads before any chat.

/** A pane's own target: the page target it sits on, and its pane. */
export type PaneTargetInfo = {
  page: EventTarget;
  pane: string;
  /** The pane the person works in now. */
  focusedPane: () => string;
};

const paneTargets = new WeakMap<EventTarget, PaneTargetInfo>();

export function registerPaneTarget(target: EventTarget, info: PaneTargetInfo): void {
  paneTargets.set(target, info);
}

/** What a pane's target sits on, or null for a page's (or an app's) own target. */
export function paneTargetInfo(target: EventTarget): PaneTargetInfo | null {
  return paneTargets.get(target) ?? null;
}

/** The pane an event was requested from, for events a pane (or the page, for a pane) dispatched. */
const requestingPane = new WeakMap<Event, string>();

/** Marks `event` as requested from `pane`, so only that pane hears it. */
export function markPaneRequest(event: Event, pane: string): Event {
  requestingPane.set(event, pane);
  return event;
}

/** The pane `event` was requested from, if one was named. */
export function paneRequestOf(event: Event): string | undefined {
  return requestingPane.get(event);
}

/** The page target under a pane's, so state kept per app is shared by its panes. */
export function pageTargetOf(target: EventTarget): EventTarget {
  return paneTargets.get(target)?.page ?? target;
}
