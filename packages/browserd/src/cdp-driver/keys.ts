import {
  type BrowserActionCommand as BrowserActionCommandValue,
  InteractionSecretValueError,
  materializeBrowserActionSecrets,
} from "@opengeni/contracts";
import { InteractionDefiniteDriverError } from "@opengeni/interaction";

export type ParsedKey = {
  key: string;
  code: string;
  keyCode: number;
  modifiers: number;
  text: string;
};

// The keys of a US keyboard that give printable ASCII characters other than
// letters and digits, as [unshifted, shifted, code, Windows virtual key code].
const US_SYMBOL_KEYS: readonly (readonly [string, string, string, number])[] = [
  ["1", "!", "Digit1", 49],
  ["2", "@", "Digit2", 50],
  ["3", "#", "Digit3", 51],
  ["4", "$", "Digit4", 52],
  ["5", "%", "Digit5", 53],
  ["6", "^", "Digit6", 54],
  ["7", "&", "Digit7", 55],
  ["8", "*", "Digit8", 56],
  ["9", "(", "Digit9", 57],
  ["0", ")", "Digit0", 48],
  ["`", "~", "Backquote", 192],
  ["-", "_", "Minus", 189],
  ["=", "+", "Equal", 187],
  ["[", "{", "BracketLeft", 219],
  ["]", "}", "BracketRight", 221],
  ["\\", "|", "Backslash", 220],
  [";", ":", "Semicolon", 186],
  ["'", '"', "Quote", 222],
  [",", "<", "Comma", 188],
  [".", ">", "Period", 190],
  ["/", "?", "Slash", 191],
];

const US_SYMBOL_KEY_BY_CHARACTER = new Map<
  string,
  { code: string; keyCode: number; shift: boolean }
>(
  US_SYMBOL_KEYS.flatMap(([plain, shifted, code, keyCode]) => [
    [plain, { code, keyCode, shift: false }],
    [shifted, { code, keyCode, shift: true }],
  ]),
);

const SHIFT_MODIFIER = 8;

/** A literal character as one key press (typed with `type.mode: "keys"`): the
 * key a person presses for it on a US keyboard, with Shift held when that key
 * needs it, so that pages reading physical keys and Shift (remote-desktop
 * viewers) get the same character as pages reading the key's text. Other
 * characters are sent as text with no physical key. */
export function characterKey(character: string): ParsedKey {
  if (character === "\n" || character === "\r") {
    return { key: "Enter", code: "Enter", keyCode: 13, modifiers: 0, text: "\r" };
  }
  if (character === " ") return { key: " ", code: "Space", keyCode: 32, modifiers: 0, text: " " };
  if (/^[0-9]$/u.test(character)) {
    return {
      key: character,
      code: `Digit${character}`,
      keyCode: character.charCodeAt(0),
      modifiers: 0,
      text: character,
    };
  }
  if (/^[a-z]$/iu.test(character)) {
    const upper = character.toUpperCase();
    return {
      key: character,
      code: `Key${upper}`,
      keyCode: upper.charCodeAt(0),
      modifiers: character === upper ? SHIFT_MODIFIER : 0,
      text: character,
    };
  }
  const symbol = US_SYMBOL_KEY_BY_CHARACTER.get(character);
  if (symbol) {
    return {
      key: character,
      code: symbol.code,
      keyCode: symbol.keyCode,
      modifiers: symbol.shift ? SHIFT_MODIFIER : 0,
      text: character,
    };
  }
  return { key: character, code: "", keyCode: 0, modifiers: 0, text: character };
}

// The modifier keys behind the CDP modifier bits, in the order they go down.
export const MODIFIER_KEYS: readonly { bit: number; key: string; code: string; keyCode: number }[] =
  [
    { bit: 2, key: "Control", code: "ControlLeft", keyCode: 17 },
    { bit: 1, key: "Alt", code: "AltLeft", keyCode: 18 },
    { bit: 4, key: "Meta", code: "MetaLeft", keyCode: 91 },
    { bit: SHIFT_MODIFIER, key: "Shift", code: "ShiftLeft", keyCode: 16 },
  ];

/** Replace `{{secret:…}}` references with the controller-private values right
 * before dispatch. The returned command no longer carries the side map, so
 * nothing downstream can echo it. */
export function materializeCommandSecrets(
  command: BrowserActionCommandValue,
): BrowserActionCommandValue {
  if (command.secretValues === undefined) return command;
  try {
    const action = materializeBrowserActionSecrets(command);
    const { secretValues: _consumed, ...rest } = command;
    return { ...rest, action };
  } catch (error) {
    if (error instanceof InteractionSecretValueError) {
      throw new InteractionDefiniteDriverError("invalid_action", error.message);
    }
    throw error;
  }
}

export function parseKey(input: string, mac: boolean): ParsedKey {
  const parts = input.split("+");
  const rawKey = parts.pop()?.trim();
  if (!rawKey) throw new InteractionDefiniteDriverError("invalid_action", "browser key is invalid");
  let modifiers = 0;
  for (const part of parts) {
    const modifier = part.trim().toLowerCase();
    if (modifier === "alt" || modifier === "option") modifiers |= 1;
    else if (modifier === "control" || modifier === "ctrl") modifiers |= 2;
    else if (modifier === "mod") modifiers |= mac ? 4 : 2;
    else if (modifier === "meta" || modifier === "command" || modifier === "cmd") modifiers |= 4;
    else if (modifier === "shift") modifiers |= 8;
    else
      throw new InteractionDefiniteDriverError("invalid_action", "browser key modifier is invalid");
  }
  if (rawKey.toLowerCase() === "mod") {
    throw new InteractionDefiniteDriverError(
      "invalid_action",
      "browser key requires a non-modifier key",
    );
  }
  const special = KEY_DEFINITIONS[rawKey.toLowerCase()];
  if (special) return { ...special, modifiers, text: special.text ?? "" };
  if ([...rawKey].length !== 1) {
    throw new InteractionDefiniteDriverError("invalid_action", "browser key is unsupported");
  }
  const upper = rawKey.toUpperCase();
  // A digit or symbol is the key that gives it on a US keyboard, with Shift
  // held when that key needs it, as typed text is.
  const symbol = /[a-z]/iu.test(rawKey) ? undefined : US_SYMBOL_KEY_BY_CHARACTER.get(rawKey);
  // A letter in a key combination is the key a browser reports for it:
  // lowercase unless Shift is held, whichever case was written.
  const letterKey =
    /^[a-z]$/iu.test(rawKey) && modifiers !== 0
      ? (modifiers & SHIFT_MODIFIER) !== 0
        ? upper
        : rawKey.toLowerCase()
      : rawKey;
  return {
    key: letterKey,
    code: symbol ? symbol.code : /[a-z]/iu.test(rawKey) ? `Key${upper}` : rawKey,
    keyCode: symbol ? symbol.keyCode : (upper.codePointAt(0) ?? 0),
    modifiers: symbol?.shift ? modifiers | SHIFT_MODIFIER : modifiers,
    text: modifiers === 0 ? rawKey : "",
  };
}

type KeyDefinition = { key: string; code: string; keyCode: number; text?: string };

const NAMED_KEY_DEFINITIONS: Record<string, KeyDefinition> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  insert: { key: "Insert", code: "Insert", keyCode: 45 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  contextmenu: { key: "ContextMenu", code: "ContextMenu", keyCode: 93 },
  space: { key: " ", code: "Space", keyCode: 32, text: " " },
};

// Standard key names (KeyboardEvent.key, case-insensitive), the function keys
// F1-F24, and the common short spellings of the same keys.
const KEY_DEFINITIONS: Record<string, KeyDefinition> = {
  ...NAMED_KEY_DEFINITIONS,
  ...Object.fromEntries(
    Array.from({ length: 24 }, (_, index) => {
      const name = `F${index + 1}`;
      return [name.toLowerCase(), { key: name, code: name, keyCode: 112 + index }];
    }),
  ),
  esc: NAMED_KEY_DEFINITIONS.escape!,
  return: NAMED_KEY_DEFINITIONS.enter!,
  del: NAMED_KEY_DEFINITIONS.delete!,
  ins: NAMED_KEY_DEFINITIONS.insert!,
  pgup: NAMED_KEY_DEFINITIONS.pageup!,
  pgdn: NAMED_KEY_DEFINITIONS.pagedown!,
  up: NAMED_KEY_DEFINITIONS.arrowup!,
  down: NAMED_KEY_DEFINITIONS.arrowdown!,
  left: NAMED_KEY_DEFINITIONS.arrowleft!,
  right: NAMED_KEY_DEFINITIONS.arrowright!,
};

/** Resolves once work a page scheduled in response to the last key (a task
 * queued in the next animation frame, such as a React effect moving focus)
 * has run. A hidden tab produces no frames, so it is waited on for 50 ms only.
 * A visible tab's next frame can come well after 50 ms on a busy machine, and
 * giving up early sends the next key to the old field, so it gets a longer
 * safety cap. */
export const AFTER_KEY_EFFECTS_EXPRESSION = `new Promise((resolve) => {
  const done = () => resolve(true);
  setTimeout(done, document.visibilityState === "hidden" ? 50 : 1000);
  requestAnimationFrame(() => setTimeout(done, 0));
})`;

/** Sends one key event, spaced from the one before. */
export type KeyEventPacer = <T>(send: () => Promise<T>) => Promise<T>;

/**
 * Returns a pacer that starts each send at least intervalMs after the
 * previous send finished. Input.dispatchKeyEvent finishes once the page has
 * handled the event, so the page, too, sees the events at least intervalMs
 * apart. Spacing the sends' starts instead does not: an event the page
 * handles late lands close to the next one.
 */
export function keyEventPacer(intervalMs: number): KeyEventPacer {
  let last = Number.NEGATIVE_INFINITY;
  return async (send) => {
    const wait = last + intervalMs - performance.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, Math.ceil(wait)));
    try {
      return await send();
    } finally {
      last = performance.now();
    }
  };
}
