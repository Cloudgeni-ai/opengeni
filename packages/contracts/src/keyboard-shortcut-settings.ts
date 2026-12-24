/**
 * A person's own keyboard shortcuts, as their account keeps them.
 *
 * Mac and Windows/Linux keys are kept apart: the modifiers differ, and so do
 * the keys the system and browsers use themselves. Only what someone changed is
 * stored; every other action keeps its standard keys, also when a later release
 * changes those. This file has no dependencies, so the first page load can read
 * it; the request and response schemas are in `./keyboard-shortcuts`.
 */

export const KEYBOARD_SHORTCUT_PLATFORMS = ["mac", "other"] as const;
export type KeyboardShortcutPlatform = (typeof KEYBOARD_SHORTCUT_PLATFORMS)[number];

export type KeyboardShortcutKey = {
  /** `KeyboardEvent.code`: the physical key, e.g. `"KeyO"`. */
  code: string;
  /** Command on Mac, Ctrl elsewhere. */
  mod?: boolean;
  shift?: boolean;
  /** Option on Mac, Alt elsewhere. */
  alt?: boolean;
  /** The Control key on Mac. */
  control?: boolean;
  /** What the key types on the person's layout, when that isn't what `code` says ("Ø"). */
  label?: string;
};

/** Action id to its keys; an empty list means the action has none. */
export type PlatformKeyboardShortcuts = Record<string, readonly KeyboardShortcutKey[]>;

export type KeyboardShortcutSettings = Record<KeyboardShortcutPlatform, PlatformKeyboardShortcuts>;

export const NO_KEYBOARD_SHORTCUT_CHANGES: KeyboardShortcutSettings = { mac: {}, other: {} };

export const KEYBOARD_SHORTCUT_ACTION_PATTERN = /^[a-z][A-Za-z0-9.]{0,63}$/;
export const KEYBOARD_SHORTCUT_CODE_PATTERN = /^[A-Z][A-Za-z0-9]{0,23}$/;
/** One visible character. */
export const KEYBOARD_SHORTCUT_LABEL_PATTERN = /^[^\s\p{C}]$/u;
export const MAX_KEYBOARD_SHORTCUT_ACTIONS = 64;
export const MAX_KEYBOARD_SHORTCUT_KEYS = 2;

const MODIFIERS = ["mod", "shift", "alt", "control"] as const;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseKey(value: unknown): KeyboardShortcutKey | null {
  const input = record(value);
  if (!input || typeof input.code !== "string") return null;
  if (!KEYBOARD_SHORTCUT_CODE_PATTERN.test(input.code)) return null;
  const key: KeyboardShortcutKey = { code: input.code };
  for (const modifier of MODIFIERS) if (input[modifier] === true) key[modifier] = true;
  if (typeof input.label === "string" && KEYBOARD_SHORTCUT_LABEL_PATTERN.test(input.label)) {
    key.label = input.label;
  }
  return key;
}

function parsePlatform(value: unknown): PlatformKeyboardShortcuts {
  const shortcuts: Record<string, KeyboardShortcutKey[]> = {};
  let count = 0;
  for (const [id, keys] of Object.entries(record(value) ?? {})) {
    if (!KEYBOARD_SHORTCUT_ACTION_PATTERN.test(id) || !Array.isArray(keys)) continue;
    const parsed = keys.flatMap((key) => parseKey(key) ?? []).slice(0, MAX_KEYBOARD_SHORTCUT_KEYS);
    // Keys this release can't read are left out; the action then keeps its standard ones.
    if (keys.length > 0 && parsed.length === 0) continue;
    shortcuts[id] = parsed;
    if (++count === MAX_KEYBOARD_SHORTCUT_ACTIONS) break;
  }
  return shortcuts;
}

/** Reads stored shortcuts leniently: what another release saved and this one can't read is left out. */
export function parseKeyboardShortcutSettings(value: unknown): KeyboardShortcutSettings {
  const input = record(value);
  return { mac: parsePlatform(input?.mac), other: parsePlatform(input?.other) };
}
