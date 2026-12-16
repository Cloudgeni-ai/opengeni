import { paneTargetInfo } from "./pane-targets";

/**
 * Something each pane of an app announces (its composer's model picker, the
 * meeting it shows), kept per app. A pane reads its own; the app's own target
 * (the ⌘K menu, page-wide keys) reads the focused pane's, or, with
 * `fallback`, the only one announced when the focused pane has none.
 */
export function createPaneScopedStore<T>(options: { fallback?: boolean } = {}) {
  type Entry = {
    values: Map<string, T>;
    focusedPane: (() => string) | null;
    listeners: Set<() => void>;
  };
  const entries = new WeakMap<EventTarget, Entry>();
  const resolve = (target: EventTarget) => {
    const info = paneTargetInfo(target);
    const page = info?.page ?? target;
    let current = entries.get(page);
    if (!current) {
      current = { values: new Map(), focusedPane: null, listeners: new Set() };
      entries.set(page, current);
    }
    if (info) current.focusedPane = info.focusedPane;
    return { entry: current, pane: info?.pane ?? null };
  };
  const notify = (entry: Entry) => {
    for (const listener of entry.listeners) listener();
  };
  return {
    publish(target: EventTarget, value: T): void {
      const { entry, pane } = resolve(target);
      entry.values.set(pane ?? "", value);
      notify(entry);
    },
    /** Withdraws `value` if it is still the one announced there. */
    withdraw(target: EventTarget, value: T): void {
      const { entry, pane } = resolve(target);
      if (entry.values.get(pane ?? "") !== value) return;
      entry.values.delete(pane ?? "");
      notify(entry);
    },
    read(target: EventTarget): T | null {
      const { entry, pane } = resolve(target);
      if (pane !== null) return entry.values.get(pane) ?? null;
      const focused = entry.focusedPane?.();
      const own = entry.values.get(focused ?? "") ?? entry.values.get("");
      if (own !== undefined) return own;
      if (options.fallback && entry.values.size === 1) return entry.values.values().next().value!;
      return null;
    },
    subscribe(target: EventTarget, listener: () => void): () => void {
      const { entry } = resolve(target);
      entry.listeners.add(listener);
      return () => {
        entry.listeners.delete(listener);
      };
    },
  };
}
