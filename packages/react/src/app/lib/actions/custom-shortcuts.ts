/**
 * A person's own keyboard shortcuts on top of the registry's standard ones.
 *
 * Everything that shows or listens for a key asks here, so a changed key is the
 * same in ⌘K, menus, tooltips, the shortcut sheet, the desktop menu bar and the
 * key listener. Without changes the answer is exactly the registry's.
 */
import type {
  KeyboardShortcutKey,
  PlatformKeyboardShortcuts,
} from "@opengeni/contracts/keyboard-shortcut-settings";
import {
  applicableChords,
  chordId,
  currentPlatform,
  type ActionSurface,
  type Chord,
  type ChordPlatform,
} from "./chords";
import { useCustomShortcuts } from "../custom-shortcuts-context";
import { desktopBridge } from "../desktop";
import { shortcutRefusal } from "./key-owners";
import { appActions, type AppAction } from "./registry";

/** Whether keys are the desktop app's or a browser's; a browser keeps some for itself. */
export const appSurface: ActionSurface = desktopBridge ? "desktop" : "web";

/** Actions whose keys are part of how they work: a row of numbers, and one that needs its modifier held. */
const FIXED = new Set(["go.pinnedChat", "go.recentChat"]);

export function canChangeShortcut(action: AppAction): boolean {
  return !FIXED.has(action.id);
}

/** Formatting keys in rich text (bold, italic, underline), which editors keep. */
function isFormattingKey(key: KeyboardShortcutKey): boolean {
  return (
    Boolean(key.mod) &&
    !key.shift &&
    !key.alt &&
    !key.control &&
    ["KeyB", "KeyI", "KeyU"].includes(key.code)
  );
}

export function customChord(key: KeyboardShortcutKey): Chord {
  return isFormattingKey(key) ? { ...key, formatting: true } : { ...key };
}

/** A person's keys for an action that work on this surface, or null when they changed nothing usable here. */
function changedChords(
  action: AppAction,
  changes: PlatformKeyboardShortcuts,
  surface: ActionSurface,
  platform: ChordPlatform,
): Chord[] | null {
  const keys = canChangeShortcut(action) ? changes[action.id] : undefined;
  if (!keys) return null;
  const chords = keys
    .map(customChord)
    .filter((chord) => shortcutRefusal(chord, surface, platform) === null);
  // A key chosen in the desktop app that a browser keeps for itself: the
  // browser goes on with the standard one.
  if (keys.length > 0 && chords.length === 0) return null;
  // "?" comes along with whatever key the overview has; removing it removes both.
  const typed =
    chords.length > 0 ? (action.chords ?? []).filter((chord) => chord.character !== undefined) : [];
  return [...chords, ...typed];
}

export type ResolvedShortcuts = ReadonlyMap<string, readonly Chord[]>;

const NO_CHORDS: readonly Chord[] = [];
const resolved = new WeakMap<PlatformKeyboardShortcuts, Map<string, ResolvedShortcuts>>();
const STANDARD: PlatformKeyboardShortcuts = {};

/**
 * Every action's keys. A key belongs to one action: one the person chose wins
 * over a standard one, which then gives way until the key is free again.
 */
export function resolveShortcuts(
  changes: PlatformKeyboardShortcuts | null | undefined,
  surface: ActionSurface,
  platform: ChordPlatform,
): ResolvedShortcuts {
  const source = changes ?? STANDARD;
  let cache = resolved.get(source);
  if (!cache) resolved.set(source, (cache = new Map()));
  const cacheKey = `${surface}/${platform}`;
  const known = cache.get(cacheKey);
  if (known) return known;

  const taken = new Set<string>();
  const chosen = new Map<string, Chord[]>();
  for (const action of appActions()) {
    const chords = changedChords(action, source, surface, platform);
    if (!chords) continue;
    // Two pages can save the same key for two actions; the first keeps it.
    const free = chords.filter((chord) => !taken.has(chordId(chord, platform)));
    for (const chord of free) taken.add(chordId(chord, platform));
    chosen.set(action.id, free);
  }
  const all = new Map<string, readonly Chord[]>();
  for (const action of appActions()) {
    all.set(
      action.id,
      chosen.get(action.id) ??
        applicableChords(action.chords, surface, platform).filter(
          (chord) => !taken.has(chordId(chord, platform)),
        ),
    );
  }
  cache.set(cacheKey, all);
  return all;
}

export function shortcutsFor(shortcuts: ResolvedShortcuts, actionId: string): readonly Chord[] {
  return shortcuts.get(actionId) ?? NO_CHORDS;
}

/** An action's keys as the person has them, on this platform. */
export function useActionChords(actionId: string, surface: ActionSurface): readonly Chord[] {
  const custom = useCustomShortcuts();
  return shortcutsFor(resolveShortcuts(custom?.changes, surface, currentPlatform()), actionId);
}

/**
 * The keys that open Find in chat, or null for the standard one: a chat's find
 * listens for its own key, and takes ⌘F as well as Ctrl+F on a Mac.
 */
export function useFindChords(): readonly Chord[] | null {
  const changes = useCustomShortcuts()?.changes;
  const chords = useActionChords("chat.find", appSurface);
  return changes && (changes["chat.find"] || chords.length === 0) ? chords : null;
}

/** The action that has a key now, other than `exceptId`. */
export function shortcutHolder(
  chord: Chord,
  exceptId: string,
  changes: PlatformKeyboardShortcuts,
  surface: ActionSurface,
  platform: ChordPlatform,
): AppAction | null {
  const id = chordId(chord, platform);
  // Also what only the desktop app uses, since the keys follow the person there.
  for (const where of surface === "web" ? (["web", "desktop"] as const) : (["desktop"] as const)) {
    const shortcuts = resolveShortcuts(changes, where, platform);
    const holder = appActions().find(
      (action) =>
        action.id !== exceptId &&
        shortcutsFor(shortcuts, action.id).some((held) => chordId(held, platform) === id),
    );
    if (holder) return holder;
  }
  return null;
}

function without(changes: PlatformKeyboardShortcuts, actionId: string): PlatformKeyboardShortcuts {
  return Object.fromEntries(Object.entries(changes).filter(([id]) => id !== actionId));
}

function letGo(
  changes: PlatformKeyboardShortcuts,
  actionId: string,
  ids: ReadonlySet<string>,
  platform: ChordPlatform,
): PlatformKeyboardShortcuts {
  // Whoever chose one of these keys goes back to its standard one; a standard
  // key gives way by itself.
  return Object.fromEntries(
    Object.entries(changes).filter(
      ([id, keys]) =>
        id === actionId || !keys.some((key) => ids.has(chordId(customChord(key), platform))),
    ),
  );
}

/** Gives an action this key and takes it from any other. */
export function setShortcut(
  changes: PlatformKeyboardShortcuts,
  action: AppAction,
  key: KeyboardShortcutKey,
  platform: ChordPlatform,
): PlatformKeyboardShortcuts {
  const id = chordId(customChord(key), platform);
  const rest = without(letGo(changes, action.id, new Set([id]), platform), action.id);
  const standard = applicableChords(action.chords, "desktop", platform).filter(
    (chord) => !chord.character,
  );
  // Choosing the only standard key again is the same as changing nothing.
  if (standard.length === 1 && chordId(standard[0]!, platform) === id) return rest;
  return { ...rest, [action.id]: [key] };
}

export function removeShortcut(
  changes: PlatformKeyboardShortcuts,
  action: AppAction,
): PlatformKeyboardShortcuts {
  return { ...changes, [action.id]: [] };
}

/** Back to the action's standard keys, taking them from whoever chose one meanwhile. */
export function resetShortcut(
  changes: PlatformKeyboardShortcuts,
  action: AppAction,
  platform: ChordPlatform,
): PlatformKeyboardShortcuts {
  const ids = new Set((action.chords ?? []).map((chord) => chordId(chord, platform)));
  return without(letGo(changes, action.id, ids, platform), action.id);
}

/** Who chose one of an action's standard keys, so resetting it would take that key back. */
export function resetTakesFrom(
  changes: PlatformKeyboardShortcuts,
  action: AppAction,
  platform: ChordPlatform,
): { holder: AppAction; chord: Chord } | null {
  for (const chord of applicableChords(action.chords, "desktop", platform)) {
    const id = chordId(chord, platform);
    const holder = appActions().find(
      (other) =>
        other.id !== action.id &&
        changes[other.id]?.some((key) => chordId(customChord(key), platform) === id),
    );
    if (holder) return { holder, chord };
  }
  return null;
}
