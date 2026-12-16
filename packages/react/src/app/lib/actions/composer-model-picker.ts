/**
 * The chat composer's model picker, as the "Choose model" key (⌃⇧M) reaches
 * it: the composer on screen offers a way to open and close its picker. Kept
 * per app request target (see `useUiEventTarget`), so two embedded apps on one
 * page never open each other's picker. With two chats side by side the key
 * opens the picker of the chat the person works in.
 */
import { useEffect, useRef, useSyncExternalStore } from "react";

import { createPaneScopedStore } from "../pane-scoped-store";

/** The registry's id for the action. */
export const CHOOSE_MODEL_ACTION_ID = "composer.chooseModel";

type Toggle = () => void;

const pickers = createPaneScopedStore<Toggle>();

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
    pickers.publish(target, announced);
    return () => pickers.withdraw(target, announced);
  }, [target, usable]);
}

/** Opens or closes the model picker of the composer on screen in this app, if any. */
export function useComposerModelPicker(target: EventTarget): Toggle | null {
  return useSyncExternalStore(
    (listener) => pickers.subscribe(target, listener),
    () => pickers.read(target),
    () => null,
  );
}
