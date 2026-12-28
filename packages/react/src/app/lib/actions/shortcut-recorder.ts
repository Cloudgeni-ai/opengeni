/** Turns the keys someone presses into the shortcut to save, on any keyboard layout. */
import type { KeyboardShortcutKey } from "@opengeni/contracts/keyboard-shortcut-settings";
import { chordKeyName, punctuationCode, type ChordPlatform } from "./chords";

export type RecordedPress =
  /** Only modifiers so far, as keycaps. */
  | { kind: "held"; keys: string[] }
  | { kind: "key"; key: KeyboardShortcutKey }
  /** A press that can't be told apart from typing or belongs to Windows. */
  | { kind: "refused"; message: string };

type Press = Pick<KeyboardEvent, "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> &
  Partial<Pick<KeyboardEvent, "getModifierState">>;

const MODIFIER_KEYS = /^(Meta|OS|Control|Alt|AltGraph|Shift|CapsLock|Fn)$/;

/** What each physical key types, where the browser says (Chrome, Edge and the desktop app). */
export async function readKeyboardLayout(): Promise<ReadonlyMap<string, string> | null> {
  const keyboard = (
    navigator as Navigator & {
      keyboard?: { getLayoutMap?(): Promise<ReadonlyMap<string, string>> };
    }
  ).keyboard;
  try {
    return (await keyboard?.getLayoutMap?.()) ?? null;
  } catch {
    return null;
  }
}

function heldKeys(event: Press, platform: ChordPlatform): string[] {
  return platform === "mac"
    ? [
        ...(event.ctrlKey ? ["⌃"] : []),
        ...(event.altKey ? ["⌥"] : []),
        ...(event.shiftKey ? ["⇧"] : []),
        ...(event.metaKey ? ["⌘"] : []),
      ]
    : [
        ...(event.ctrlKey ? ["Ctrl"] : []),
        ...(event.altKey ? ["Alt"] : []),
        ...(event.shiftKey ? ["Shift"] : []),
      ];
}

/** The character the key types without modifiers, when that can be known. */
function plainCharacter(
  event: Press,
  platform: ChordPlatform,
  layout: ReadonlyMap<string, string> | null,
): string | null {
  const known = layout?.get(event.code);
  if (known) return known;
  // Option types another character on a Mac, and Shift another symbol.
  if ([...event.key].length !== 1 || (event.altKey && platform === "mac")) return null;
  const letter = event.key.toLowerCase() !== event.key.toUpperCase();
  return event.shiftKey && !letter ? null : event.key.toLowerCase();
}

export function readPress(
  event: Press,
  platform: ChordPlatform,
  layout: ReadonlyMap<string, string> | null,
): RecordedPress {
  if (MODIFIER_KEYS.test(event.key)) return { kind: "held", keys: heldKeys(event, platform) };
  if (platform === "other") {
    if (event.metaKey) {
      return { kind: "refused", message: "The Windows key belongs to the system." };
    }
    if (event.getModifierState?.("AltGraph")) {
      return { kind: "refused", message: "AltGr types characters on this keyboard." };
    }
  }
  const key: KeyboardShortcutKey = {
    code: event.code,
    ...((platform === "mac" ? event.metaKey : event.ctrlKey) ? { mod: true } : {}),
    ...(platform === "mac" && event.ctrlKey ? { control: true } : {}),
    ...(event.altKey ? { alt: true } : {}),
    ...(event.shiftKey ? { shift: true } : {}),
  };
  // Shortcuts name digits by their key, also where the layout types "&" there.
  // Punctuation goes by the character: "/" is Shift+7 on a Norwegian keyboard,
  // and ⌘/ is the same shortcut there as everywhere else.
  const typed = event.altKey ? undefined : punctuationCode(event.key);
  if (typed && (typed !== event.code || !event.shiftKey)) {
    delete key.shift;
    return { kind: "key", key: { ...key, code: typed } };
  }
  if (/^Digit/.test(event.code)) return { kind: "key", key };
  const character = plainCharacter(event, platform, layout);
  if (
    character &&
    /\S/.test(character) &&
    character.toUpperCase() !== chordKeyName(key, "accelerator")
  ) {
    key.label = character.toUpperCase();
    // "ß" has no capital of one character.
    if ([...key.label].length !== 1) key.label = character;
  }
  return { kind: "key", key };
}
