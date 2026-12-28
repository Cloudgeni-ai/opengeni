/**
 * Keyboard chords: matching, platform notation and desktop accelerators.
 *
 * A chord always has ⌘ (Mac) or Ctrl (Windows and Linux) unless it is a
 * navigation chord with ⌥/Alt, so it never fights with typing. The exception is
 * a typed character ("?"), which counts only where nothing takes typing; see
 * `takesTyping`. Chords match on
 * `KeyboardEvent.code`, which names the physical key, so they work on every
 * keyboard layout. Punctuation also matches the character typed, because many
 * layouts put it elsewhere: "/" is ⇧7 on Nordic and German keyboards.
 */
import { currentPlatform, type ChordPlatform } from "./platform";

export { currentPlatform, type ChordPlatform };

export type ActionSurface = "web" | "desktop";

export type Chord = {
  /** `KeyboardEvent.code`, e.g. `"KeyO"`, `"Comma"`, `"ArrowDown"`, `"Digit1"`. */
  code: string;
  /** ⌘ on Mac, Ctrl elsewhere. */
  mod?: boolean;
  shift?: boolean;
  /** ⌥ on Mac, Alt elsewhere. */
  alt?: boolean;
  /** The Control key itself on Mac (⌃). Ignored elsewhere, where `mod` is Ctrl. */
  control?: boolean;
  /**
   * This typed character instead of `code` and the modifiers, wherever the
   * layout puts it: "?" is ⇧/ on US keyboards and ⇧+ on Nordic ones.
   */
  character?: string;
  /** What the key types on the person's layout, when `code` doesn't say it ("Ø"). */
  label?: string;
  /** Only on this surface (browsers reserve some keys). */
  only?: ActionSurface;
  /** Only on this platform. */
  platform?: ChordPlatform;
  /**
   * A text-formatting key (⌘B is bold): rich-text editors keep it, so the page
   * handles it and the desktop menu bar never owns it.
   */
  formatting?: boolean;
};

/** The chords that apply on this surface and platform, in priority order. */
export function applicableChords(
  chords: readonly Chord[] | undefined,
  surface: ActionSurface,
  platform: ChordPlatform,
): Chord[] {
  return (chords ?? []).filter(
    (chord) =>
      (!chord.only || chord.only === surface) && (!chord.platform || chord.platform === platform),
  );
}

/** One spelling per key press, so two chords compare equal when the same press makes both. */
export function chordId(chord: Chord, platform: ChordPlatform): string {
  if (chord.character) return `typed:${chord.character}`;
  return [
    ...(chord.mod ? ["mod"] : []),
    ...(chord.control && platform === "mac" ? ["control"] : []),
    ...(chord.alt ? ["alt"] : []),
    ...(chord.shift ? ["shift"] : []),
    chord.code,
  ].join("+");
}

export function matchesChord(
  event: Pick<
    KeyboardEvent,
    "code" | "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey" | "repeat" | "isComposing"
  > &
    Partial<Pick<KeyboardEvent, "getModifierState">>,
  chord: Chord,
  platform: ChordPlatform,
): boolean {
  if (event.repeat || event.isComposing) return false;
  if (chord.character) {
    // Shift and Option are part of typing it on some layouts.
    return event.key === chord.character && !event.metaKey && !event.ctrlKey;
  }
  // Windows reports AltGr as Ctrl+Alt, so a Ctrl+Alt chord would take a
  // character someone is typing: AltGr+A is "ą" on Polish keyboards and AltGr+B
  // is "{" on Czech and Hungarian ones. Windows apps cannot tell the two apart
  // either, so on those layouts the character wins.
  if (platform === "other" && chord.mod && chord.alt && event.getModifierState?.("AltGraph")) {
    return false;
  }
  if (event.code === chord.code) {
    if (Boolean(chord.shift) !== event.shiftKey) return false;
  } else {
    // The character on another key: whatever Shift it took to type it is part
    // of typing the character, so only a chord without Shift can match this way.
    // A chord with a label is that physical key: ⌘Ø is not ⌘; because US keyboards say so.
    const character = chord.label ? undefined : PUNCTUATION[chord.code];
    if (!character || chord.shift || event.key !== character) return false;
  }
  if (Boolean(chord.alt) !== event.altKey) return false;
  if (platform === "mac") {
    if (Boolean(chord.mod) !== event.metaKey) return false;
    if (Boolean(chord.control) !== event.ctrlKey) return false;
  } else {
    if (Boolean(chord.mod) !== event.ctrlKey) return false;
    if (event.metaKey) return false;
  }
  return true;
}

const PUNCTUATION: Record<string, string> = {
  Comma: ",",
  Period: ".",
  Slash: "/",
  Backslash: "\\",
  BracketLeft: "[",
  BracketRight: "]",
  Semicolon: ";",
  Quote: "'",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
};

/** The punctuation key a character stands for, wherever the layout has it: "/" is `Slash`. */
export function punctuationCode(character: string): string | undefined {
  return Object.keys(PUNCTUATION).find((code) => PUNCTUATION[code] === character);
}

const KEY_NAMES: Record<string, { mac: string; other: string; accelerator: string }> = {
  Comma: { mac: ",", other: ",", accelerator: "," },
  Period: { mac: ".", other: ".", accelerator: "." },
  Slash: { mac: "/", other: "/", accelerator: "/" },
  Backslash: { mac: "\\", other: "\\", accelerator: "\\" },
  BracketLeft: { mac: "[", other: "[", accelerator: "[" },
  BracketRight: { mac: "]", other: "]", accelerator: "]" },
  Semicolon: { mac: ";", other: ";", accelerator: ";" },
  Quote: { mac: "'", other: "'", accelerator: "'" },
  Minus: { mac: "-", other: "-", accelerator: "-" },
  Equal: { mac: "=", other: "=", accelerator: "=" },
  Backquote: { mac: "`", other: "`", accelerator: "`" },
  ArrowUp: { mac: "↑", other: "↑", accelerator: "Up" },
  ArrowDown: { mac: "↓", other: "↓", accelerator: "Down" },
  ArrowLeft: { mac: "←", other: "←", accelerator: "Left" },
  ArrowRight: { mac: "→", other: "→", accelerator: "Right" },
  Enter: { mac: "↩", other: "Enter", accelerator: "Return" },
  Escape: { mac: "Esc", other: "Esc", accelerator: "Escape" },
  Tab: { mac: "⇥", other: "Tab", accelerator: "Tab" },
  Space: { mac: "Space", other: "Space", accelerator: "Space" },
  Backspace: { mac: "⌫", other: "Backspace", accelerator: "Backspace" },
  PageUp: { mac: "⇞", other: "PgUp", accelerator: "PageUp" },
  PageDown: { mac: "⇟", other: "PgDn", accelerator: "PageDown" },
  Home: { mac: "↖", other: "Home", accelerator: "Home" },
  End: { mac: "↘", other: "End", accelerator: "End" },
  Delete: { mac: "⌦", other: "Del", accelerator: "Delete" },
  IntlBackslash: { mac: "<", other: "<", accelerator: "<" },
};

export function chordKeyName(chord: Chord, platform: ChordPlatform | "accelerator"): string {
  return chord.label ? chord.label.toUpperCase() : keyName(chord.code, platform);
}

function keyName(code: string, platform: ChordPlatform | "accelerator"): string {
  const known = KEY_NAMES[code];
  if (known) return known[platform];
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  if (/^F[0-9]{1,2}$/.test(code)) return code;
  return code;
}

/** The chord as keycaps, in the platform's own notation: `["⌘", "⇧", "O"]` or `["Ctrl", "Shift", "O"]`. */
export function chordKeys(chord: Chord, platform: ChordPlatform): string[] {
  if (chord.character) return [chord.character];
  if (platform === "mac") {
    // Apple's order: Control, Option, Shift, Command.
    return [
      ...(chord.control ? ["⌃"] : []),
      ...(chord.alt ? ["⌥"] : []),
      ...(chord.shift ? ["⇧"] : []),
      ...(chord.mod ? ["⌘"] : []),
      chordKeyName(chord, "mac"),
    ];
  }
  return [
    ...(chord.mod ? ["Ctrl"] : []),
    ...(chord.alt ? ["Alt"] : []),
    ...(chord.shift ? ["Shift"] : []),
    chordKeyName(chord, "other"),
  ];
}

/** One string for tooltips and `title`s: `⌘⇧O` on Mac, `Ctrl+Shift+O` elsewhere. */
export function chordLabel(chord: Chord, platform: ChordPlatform): string {
  const keys = chordKeys(chord, platform);
  return platform === "mac" ? keys.join("") : keys.join("+");
}

/** The `aria-keyshortcuts` value for a chord. */
export function chordAriaKeys(chord: Chord, platform: ChordPlatform): string {
  if (chord.character) return chord.character;
  const key = chordKeyName(chord, "accelerator");
  const named =
    key === "Up" || key === "Down" || key === "Left" || key === "Right" ? `Arrow${key}` : key;
  return [
    ...(chord.control && platform === "mac" ? ["Control"] : []),
    ...(chord.mod ? [platform === "mac" ? "Meta" : "Control"] : []),
    ...(chord.alt ? ["Alt"] : []),
    ...(chord.shift ? ["Shift"] : []),
    named,
  ].join("+");
}

/** An Electron accelerator for the desktop menu bar. */
export function chordAccelerator(chord: Chord): string {
  return [
    ...(chord.control ? ["Ctrl"] : []),
    ...(chord.mod ? ["CmdOrCtrl"] : []),
    ...(chord.alt ? ["Alt"] : []),
    ...(chord.shift ? ["Shift"] : []),
    chordKeyName(chord, "accelerator"),
  ].join("+");
}

/** True when typing into this element would insert text (so bare keys belong to it). */
export function isTextEntry(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  if (target instanceof HTMLTextAreaElement) return !target.readOnly;
  if (target instanceof HTMLInputElement) {
    return !["button", "checkbox", "radio", "range", "color", "file", "submit", "reset"].includes(
      target.type,
    );
  }
  return false;
}

/** Surfaces that take typed characters without being text fields themselves. */
const TYPING_SURFACES = [
  "select",
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="combobox"]',
  // A spreadsheet cell starts editing with the character typed.
  '[role="grid"]',
  '[role="application"]',
  // A remote screen and a terminal send every key to the machine.
  "[data-opengeni-desktop]",
  ".xterm",
  "iframe",
  "object",
  "embed",
].join(",");

/**
 * True when a typed character belongs to where the key was pressed: a text
 * field (an empty one too), an editor, a grid, a terminal or a remote screen.
 * Looks inside shadow roots, whose fields the event's target does not show.
 */
export function takesTyping(event: Pick<Event, "composedPath" | "target">): boolean {
  const path = event.composedPath();
  return (path.length > 0 ? path : [event.target]).some(
    (node) => isTextEntry(node) || (node instanceof Element && node.matches(TYPING_SURFACES)),
  );
}
