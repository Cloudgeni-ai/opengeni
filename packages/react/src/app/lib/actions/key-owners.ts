/**
 * Keys that already belong to someone: the browser, the system, text editing
 * or the app's own fixed keys. A person choosing a shortcut hears whose it is
 * instead of saving one that never works, or that takes away typing.
 */
import { chordId, chordLabel, type ActionSurface, type Chord, type ChordPlatform } from "./chords";

export type ShortcutRefusal = {
  owner: "typing" | "browser" | "system" | "app" | "unknown";
  /** Said to the person after the key, e.g. "opens a new tab in your browser". */
  reason: string;
};

type Entry = [keys: string, reason: string];

/** Written as `chordId` writes them: modifiers in the order mod, control, alt, shift, then the key. */
const TYPING: Record<ChordPlatform, Entry[]> = {
  mac: [
    ["mod+KeyA", "selects all text"],
    ["mod+KeyC", "copies"],
    ["mod+KeyV mod+shift+KeyV mod+alt+shift+KeyV", "pastes"],
    ["mod+KeyX", "cuts"],
    ["mod+KeyZ", "undoes typing"],
    ["mod+shift+KeyZ", "redoes typing"],
    [
      "mod+ArrowUp mod+ArrowDown mod+ArrowLeft mod+ArrowRight alt+ArrowLeft alt+ArrowRight mod+Home mod+End alt+Home alt+End",
      "moves the cursor in text",
    ],
    [
      "mod+shift+ArrowUp mod+shift+ArrowDown mod+shift+ArrowLeft mod+shift+ArrowRight alt+shift+ArrowUp alt+shift+ArrowDown alt+shift+ArrowLeft alt+shift+ArrowRight",
      "selects text",
    ],
    [
      "control+KeyA control+KeyB control+KeyD control+KeyE control+KeyF control+KeyH control+KeyK control+KeyN control+KeyO control+KeyP control+KeyT control+KeyV control+KeyY",
      "edits text on a Mac",
    ],
  ],
  other: [
    ["mod+KeyA", "selects all text"],
    ["mod+KeyC", "copies"],
    ["mod+KeyV mod+shift+KeyV", "pastes"],
    ["mod+KeyX", "cuts"],
    ["mod+KeyZ", "undoes typing"],
    ["mod+KeyY mod+shift+KeyZ", "redoes typing"],
    [
      "mod+ArrowUp mod+ArrowDown mod+ArrowLeft mod+ArrowRight mod+Home mod+End",
      "moves the cursor in text",
    ],
    [
      "mod+shift+ArrowUp mod+shift+ArrowDown mod+shift+ArrowLeft mod+shift+ArrowRight mod+shift+Home mod+shift+End",
      "selects text",
    ],
  ],
};

const digits = (modifiers: string) =>
  Array.from({ length: 9 }, (_, index) => `${modifiers}+Digit${index + 1}`).join(" ");

const APP: Record<ChordPlatform, Entry[]> = {
  mac: [
    ["mod+Comma", "opens Settings"],
    ["mod+KeyS", "saves what you are editing"],
    ["mod+KeyG mod+shift+KeyG", "goes to the next match when you search"],
    ["mod+KeyR", "reloads the page"],
    ["mod+BracketLeft mod+BracketRight", "goes back or forward"],
    ["mod+Digit0 mod+Minus mod+Equal mod+shift+Equal", "zooms"],
    [digits("mod"), "opens a pinned chat in the desktop app"],
    [digits("mod+alt"), "switches account in the desktop app"],
  ],
  other: [
    ["mod+Comma", "opens Settings in the desktop app"],
    ["mod+KeyS", "saves what you are editing"],
    ["mod+KeyG mod+shift+KeyG", "goes to the next match when you search"],
    ["mod+KeyR", "reloads the page"],
    ["alt+ArrowLeft alt+ArrowRight", "goes back or forward"],
    ["mod+Digit0 mod+Minus mod+Equal mod+shift+Equal", "zooms"],
    [digits("mod"), "opens a pinned chat in the desktop app"],
    [digits("mod+alt"), "switches account in the desktop app"],
  ],
};

const SYSTEM: Record<ChordPlatform, Entry[]> = {
  mac: [
    ["mod+KeyQ", "quits the app"],
    ["mod+KeyW", "closes the window or tab"],
    ["mod+KeyH mod+alt+KeyH", "hides apps"],
    ["mod+KeyM mod+alt+KeyM", "minimizes the window"],
    ["mod+Backquote mod+shift+Backquote", "switches between windows"],
    ["mod+Space mod+alt+Space", "opens Spotlight"],
    ["control+Space control+alt+Space", "changes the keyboard language"],
    ["mod+control+Space", "opens Emoji & Symbols"],
    ["mod+control+KeyF", "makes the window full screen"],
    ["mod+control+KeyQ", "locks the Mac"],
    ["mod+shift+KeyQ mod+alt+shift+KeyQ", "logs you out"],
    ["mod+control+KeyD", "looks up a word"],
    ["mod+alt+KeyD", "hides the Dock"],
    ["mod+shift+Slash", "opens the Help menu"],
    [
      "mod+shift+Digit3 mod+shift+Digit4 mod+shift+Digit5 mod+shift+Digit6 mod+control+shift+Digit3 mod+control+shift+Digit4",
      "takes a screenshot",
    ],
    [
      "control+ArrowUp control+ArrowDown control+ArrowLeft control+ArrowRight",
      "opens Mission Control or switches spaces",
    ],
  ],
  other: [
    ["mod+KeyW", "closes the window or tab"],
    ["mod+KeyQ", "quits the app"],
    ["mod+KeyM", "minimizes the window"],
    ["alt+F4", "closes the window"],
    ["alt+Space", "opens the window menu"],
    ["mod+alt+Delete", "belongs to the system"],
    ["mod+alt+KeyT", "opens a terminal on some Linux desktops"],
    ["mod+alt+KeyL", "locks the screen on some Linux desktops"],
    [
      Array.from({ length: 12 }, (_, index) => `mod+alt+F${index + 1}`).join(" "),
      "switches console on Linux",
    ],
  ],
};

const BROWSER: Record<ChordPlatform, Entry[]> = {
  mac: [
    ["mod+KeyN", "opens a new window in your browser"],
    ["mod+shift+KeyN mod+shift+KeyP", "opens a private window in your browser"],
    ["mod+KeyT", "opens a new tab in your browser"],
    ["mod+shift+KeyT", "opens a closed tab in your browser"],
    ["mod+shift+KeyW", "closes the window in your browser"],
    ["mod+KeyL", "goes to your browser's address bar"],
    ["mod+shift+KeyR mod+alt+KeyR", "reloads the page in your browser"],
    ["mod+shift+KeyM", "opens your browser's profile menu"],
    ["mod+shift+KeyA", "searches tabs in your browser"],
    ["mod+alt+KeyI mod+alt+KeyJ mod+alt+KeyC mod+alt+KeyU", "opens your browser's developer tools"],
    [
      "mod+shift+BracketLeft mod+shift+BracketRight mod+alt+ArrowLeft mod+alt+ArrowRight",
      "switches tabs in your browser",
    ],
    [digits("mod"), "switches tabs in your browser"],
  ],
  other: [
    ["mod+KeyN", "opens a new window in your browser"],
    ["mod+shift+KeyN mod+shift+KeyP", "opens a private window in your browser"],
    ["mod+KeyT", "opens a new tab in your browser"],
    ["mod+shift+KeyT", "opens a closed tab in your browser"],
    ["mod+shift+KeyW mod+shift+KeyQ", "closes your browser's window"],
    ["mod+F4", "closes the tab in your browser"],
    ["mod+KeyL alt+KeyD", "goes to your browser's address bar"],
    ["mod+shift+KeyR mod+F5", "reloads the page in your browser"],
    ["mod+shift+KeyM", "opens your browser's profile menu"],
    ["mod+shift+KeyA", "searches tabs in your browser"],
    [
      "mod+shift+KeyI mod+shift+KeyJ mod+shift+KeyC mod+shift+KeyK mod+shift+KeyE",
      "opens your browser's developer tools",
    ],
    ["mod+shift+Delete", "clears data in your browser"],
    ["alt+Home", "opens your browser's home page"],
    [
      "mod+PageUp mod+PageDown mod+shift+PageUp mod+shift+PageDown",
      "switches tabs in your browser",
    ],
    [digits("mod"), "switches tabs in your browser"],
  ],
};

type Owner = "browser" | "typing" | "app" | "system";
const tables = new Map<string, Map<string, ShortcutRefusal>>();

function owners(surface: ActionSurface, platform: ChordPlatform): Map<string, ShortcutRefusal> {
  const cacheKey = `${surface}/${platform}`;
  const known = tables.get(cacheKey);
  if (known) return known;
  const table = new Map<string, ShortcutRefusal>();
  const order: [Owner, Entry[]][] = [
    // First, since the page never even hears these.
    ...(surface === "web" ? [["browser", BROWSER[platform]] as [Owner, Entry[]]] : []),
    ["typing", TYPING[platform]],
    ["app", APP[platform]],
    ["system", SYSTEM[platform]],
  ];
  for (const [owner, entries] of order) {
    for (const [keys, reason] of entries) {
      for (const key of keys.split(" ")) if (!table.has(key)) table.set(key, { owner, reason });
    }
  }
  tables.set(cacheKey, table);
  return table;
}

/** Keys that type a character; the others (arrows, Page Up, F1) type nothing. */
function typesCharacter(code: string): boolean {
  return !/^(Arrow(Up|Down|Left|Right)|Page(Up|Down)|Home|End|F[0-9]{1,2}|Enter|Delete)$/.test(
    code,
  );
}

const USABLE =
  /^(Key[A-Z]|Digit[0-9]|F([1-9]|1[0-9]|2[0-4])|Arrow(Up|Down|Left|Right)|Page(Up|Down)|Home|End|Space|Enter|Delete|Comma|Period|Slash|Backslash|BracketLeft|BracketRight|Semicolon|Quote|Minus|Equal|Backquote|IntlBackslash)$/;

/**
 * The key by what it types, since browsers and systems go by the letter: on an
 * AZERTY keyboard the key labelled A selects all, wherever it sits.
 */
function byLetter(chord: Chord): Chord {
  const letter = chord.label?.toUpperCase();
  return letter && /^[A-Z]$/.test(letter) ? { ...chord, code: `Key${letter}` } : chord;
}

/** Why this key can't be a shortcut here, or null when it can. */
export function shortcutRefusal(
  chord: Chord,
  surface: ActionSurface,
  platform: ChordPlatform,
): ShortcutRefusal | null {
  const mac = platform === "mac";
  if (!USABLE.test(chord.code)) {
    return { owner: "unknown", reason: "can't be used in a shortcut" };
  }
  const primary = Boolean(chord.mod || (mac && chord.control));
  const types = typesCharacter(chord.code);
  if (!primary && !types && !chord.alt) {
    return {
      owner: "typing",
      reason: mac ? "needs ⌘, ⌃ or ⌥ with it" : "needs Ctrl or Alt with it",
    };
  }
  if (!primary && types) {
    return {
      owner: "typing",
      reason: mac
        ? "needs ⌘ or ⌃ with it, or typing would use it"
        : "needs Ctrl with it, or typing would use it",
    };
  }
  if (chord.code === "Enter") return { owner: "app", reason: "sends messages and confirms" };
  if (chord.code === "Delete" && !(chord.mod && (chord.alt || chord.shift))) {
    return { owner: "typing", reason: "deletes text" };
  }
  return owners(surface, platform).get(chordId(byLetter(chord), platform)) ?? null;
}

/** "⌘T opens a new tab in your browser." */
export function refusalText(
  refusal: ShortcutRefusal,
  chord: Chord,
  platform: ChordPlatform,
): string {
  return `${chordLabel(chord, platform)} ${refusal.reason}.`;
}
