// Where the app hands a person's own keyboard shortcuts to everything that shows
// or listens for a key. Apart from the actions themselves, since the app
// provides them on its first load; see actions/custom-shortcuts.ts.
import { createContext, useContext } from "react";
import type { PlatformKeyboardShortcuts } from "@opengeni/contracts/keyboard-shortcut-settings";

export { currentPlatform } from "./actions/platform";

export type CustomShortcuts = {
  /** What the person changed on this platform: action id to its keys, none when removed. */
  changes: PlatformKeyboardShortcuts;
  /** Replaces the changes for this platform, here at once and on the account as soon as possible. */
  save(changes: PlatformKeyboardShortcuts): void;
  /** Where the changes are kept: on the account, or (without one) only in this browser. */
  keptIn: "account" | "browser";
  /** The last save did not reach the account; it is tried again. */
  saveFailed: boolean;
};

/** Null where nobody can change keys, such as an embedded app: standard keys only. */
const CustomShortcutsContext = createContext<CustomShortcuts | null>(null);
export const CustomShortcutsProvider = CustomShortcutsContext.Provider;

export function useCustomShortcuts(): CustomShortcuts | null {
  return useContext(CustomShortcutsContext);
}
