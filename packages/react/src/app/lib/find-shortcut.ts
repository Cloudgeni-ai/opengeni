import { useEffect } from "react";
import { currentPlatform, matchesChord, type Chord } from "./actions/chords";

/**
 * Ctrl/⌘+F (or the person's own key) opens the conversation's find while key events reach `scope`.
 * A page chat listens on the window; an embedded app or a chat in a panel
 * beside another view listens on its own element, so it takes the shortcut
 * only while focus is inside it and the rest of the page (and the browser)
 * keeps its own find. A null scope (a panel not mounted yet) takes nothing.
 */
export function useFindShortcut(
  input: {
    scope: EventTarget | null;
    /** With chats side by side: whether this chat's pane hears the key now. */
    hears?: ((event: Event) => boolean) | undefined;
    /** The person's own keys instead of Ctrl/⌘+F; an empty list is no key at all. */
    chords?: readonly Chord[] | null | undefined;
  },
  open: () => void,
): void {
  const { scope, hears, chords } = input;
  useEffect(() => {
    if (!scope) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (chords) {
        const platform = currentPlatform();
        if (!chords.some((chord) => matchesChord(event, chord, platform))) return;
      } else if (
        !(event.ctrlKey || event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "f"
      )
        return;
      if (hears && !hears(event)) return;
      const target = event.target;
      // Dialogs and embedded editors own their own keyboard search behavior.
      if (
        target instanceof Element &&
        target.closest('[role="dialog"], .cm-editor, .xterm, [data-native-find]')
      )
        return;
      event.preventDefault();
      open();
    };
    scope.addEventListener("keydown", onKeyDown as EventListener);
    return () => scope.removeEventListener("keydown", onKeyDown as EventListener);
  }, [chords, hears, open, scope]);
}
