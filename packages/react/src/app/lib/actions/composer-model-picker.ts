/**
 * The chat composer's model picker, as the "Choose model" key (⌃⇧M) reaches
 * it: the composer on screen offers a way to open and close its picker. Kept
 * per app request target (see `useUiEventTarget`), so two embedded apps on one
 * page never open each other's picker.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";

/** The registry's id for the action. */
export const CHOOSE_MODEL_ACTION_ID = "composer.chooseModel";

type Toggle = () => void;
type Entry = { toggle: Toggle | null; listeners: Set<() => void> };

const entries = new WeakMap<EventTarget, Entry>();

function entry(target: EventTarget): Entry {
  let current = entries.get(target);
  if (!current) {
    current = { toggle: null, listeners: new Set() };
    entries.set(target, current);
  }
  return current;
}

function publish(target: EventTarget, toggle: Toggle | null): void {
  const current = entry(target);
  current.toggle = toggle;
  for (const listener of current.listeners) listener();
}

/**
 * The composer's picker says it is on screen while mounted. Null while its
 * picker can't open (still loading, or the composer is disabled).
 */
export function useAnnounceComposerModelPicker(target: EventTarget, toggle: Toggle | null): void {
  const latest = useRef(toggle);
  latest.current = toggle;
  const usable = toggle !== null;
  useEffect(() => {
    if (!usable) return;
    const announced: Toggle = () => latest.current?.();
    publish(target, announced);
    return () => {
      if (entry(target).toggle === announced) publish(target, null);
    };
  }, [target, usable]);
}

/** Opens or closes the model picker of the composer on screen in this app, if any. */
export function useComposerModelPicker(target: EventTarget): Toggle | null {
  return useSyncExternalStore(
    (listener) => {
      const current = entry(target);
      current.listeners.add(listener);
      return () => {
        current.listeners.delete(listener);
      };
    },
    () => entry(target).toggle,
    () => null,
  );
}
