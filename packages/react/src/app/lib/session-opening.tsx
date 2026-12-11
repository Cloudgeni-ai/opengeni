import { useState } from "react";

/**
 * Whether the conversation can draw: its history read landed, a creation
 * handoff already shows the first message, or the view kept from the person's
 * last visit is there (the events hook reports it loaded, with its tail), so
 * a chat they come back to shows at once while the fresh read lands.
 */
export function sessionViewReady(state: {
  hasSession: boolean;
  initialHistoryReady: boolean;
  pendingCreationHandoff: boolean;
  initialLoading: boolean;
  eventCount: number;
}): boolean {
  return (
    state.hasSession &&
    (state.initialHistoryReady ||
      state.pendingCreationHandoff ||
      (!state.initialLoading && state.eventCount > 0))
  );
}

/** This visit's successful initialization, not a cache of previously seen IDs. */
export function useSessionOpening(identity: string, ready: boolean, hasEvents = false) {
  const [visit, setVisit] = useState({ identity, opened: false, hasObservedHistory: false });
  const opened = ready || (visit.identity === identity && visit.opened);
  const hasObservedHistory = hasEvents || (visit.identity === identity && visit.hasObservedHistory);
  if (
    visit.identity !== identity ||
    visit.opened !== opened ||
    visit.hasObservedHistory !== hasObservedHistory
  ) {
    setVisit({ identity, opened, hasObservedHistory });
  }
  return { opened, hasObservedHistory };
}
