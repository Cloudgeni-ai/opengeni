/*
 * Whether the chats drawer is mounted, plus the signals its menu reacts to.
 * Kept free of React Native so it can be tested on its own.
 */

export type DrawerState = {
  /** Mounted and shown (open, opening or being dragged). */
  visible: boolean;
  /** Bumped on every showing, so the menu reloads its lists. */
  refresh: number;
  /** Non-zero asks this showing to focus the search field; reset on every show and hide. */
  focusSearch: number;
};

export function createDrawerStore() {
  let state: DrawerState = { visible: false, refresh: 0, focusSearch: 0 };
  const listeners = new Set<() => void>();
  function update(next: Partial<DrawerState>) {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  }
  return {
    get: (): DrawerState => state,
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    /** Mounts the drawer; a showing starts without a search request. */
    show() {
      if (!state.visible) update({ visible: true, refresh: state.refresh + 1, focusSearch: 0 });
    },
    /** Asks the current showing to focus search. */
    requestSearch() {
      update({ focusSearch: state.focusSearch + 1 });
    },
    hide() {
      if (state.visible) update({ visible: false, focusSearch: 0 });
    },
  };
}
