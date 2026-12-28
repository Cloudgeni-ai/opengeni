import { shouldSteerOnKey, shouldSubmitOnKey } from "../../hooks/use-composer/send-input";
import type { ComposerSubmitMode } from "./types";

// Keys a screen keyboard doesn't send: pressing one shows a hardware keyboard.
const HARDWARE_KEYBOARD_KEY =
  /^(?:Arrow(?:Up|Down|Left|Right)|Escape|Home|End|PageUp|PageDown|F(?:[1-9]|1[0-2]))$/u;

// A screen keyboard takes far more of the page than this; a hardware
// keyboard's shortcut bar (iPad) or rounding takes less.
const SCREEN_KEYBOARD_MIN_HEIGHT = 120;

// The tallest the page has been at each width: where a screen keyboard
// resizes the whole page (an app's web view, `interactive-widget=
// resizes-content`), it still shows as height lost from that.
const tallestViewportByWidth = new Map<number, number>();

/** Whether this key press could only come from a hardware keyboard. */
export function isHardwareKeyboardKey(event: {
  key: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}): boolean {
  return (
    Boolean(event.metaKey || event.ctrlKey || event.altKey) || HARDWARE_KEYBOARD_KEY.test(event.key)
  );
}

/**
 * Whether a screen keyboard shows now: "covers" when it lies over the page,
 * "shrinks" when the whole page got shorter than it was at this width (a
 * keyboard in an app's web view, or a split screen), false when neither, and
 * null where that can't be measured (no visual viewport, inside another page's
 * frame, or a width not seen before a keyboard could rise, as after rotating).
 */
function screenKeyboardShown(): "covers" | "shrinks" | false | null {
  const viewport = window.visualViewport;
  if (!viewport) return null;
  try {
    if (window.top !== window.self) return null;
  } catch {
    return null;
  }
  const visible = viewport.height * viewport.scale;
  if (window.innerHeight - visible > SCREEN_KEYBOARD_MIN_HEIGHT) return "covers";
  const tallest = tallestViewportByWidth.get(window.innerWidth);
  if (tallest === undefined) return null;
  return tallest - visible > SCREEN_KEYBOARD_MIN_HEIGHT ? "shrinks" : false;
}

/**
 * Note the page's height before a screen keyboard can shrink it: as focus
 * arrives (the keyboard has not risen yet), or while nothing takes typing.
 */
export function noteViewportHeight(focusArrived?: Event): void {
  if (typeof window === "undefined") return;
  const active = document.activeElement;
  if (
    !focusArrived &&
    active instanceof HTMLElement &&
    (active.isContentEditable || /^(?:INPUT|TEXTAREA|SELECT)$/u.test(active.tagName))
  ) {
    return;
  }
  const width = window.innerWidth;
  const height = Math.max(window.innerHeight, window.visualViewport?.height ?? 0);
  if (height > (tallestViewportByWidth.get(width) ?? 0)) tallestViewportByWidth.set(width, height);
}

/**
 * True while the person types on a phone or tablet's screen keyboard: there
 * Return adds a new line and the send button sends, as in the iOS app. A
 * device with a mouse or trackpad keeps Enter to send, and so does a
 * touch-only tablet typing on a hardware keyboard: no screen keyboard shows,
 * or (where the page only got shorter, or nothing can be measured) it pressed
 * a key only hardware sends.
 */
export function returnAddsNewLine(hardwareKeyboardSeen = false): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  if (
    !window.matchMedia("(pointer: coarse)").matches ||
    window.matchMedia("(any-pointer: fine)").matches
  ) {
    return false;
  }
  const keyboard = screenKeyboardShown();
  if (keyboard === "covers") return true;
  if (keyboard === false) return false;
  return !hardwareKeyboardSeen;
}

/**
 * The send a key press asks for, or null when it edits the text. Enter sends
 * (Cmd/Ctrl+Enter the other way), except that plain Return adds a new line on
 * a screen keyboard.
 */
export function composerKeySubmitMode(
  event: Parameters<typeof shouldSubmitOnKey>[0],
  screenKeyboard: boolean,
): ComposerSubmitMode | null {
  if (!shouldSubmitOnKey(event)) return null;
  if (shouldSteerOnKey(event)) return "steer";
  return screenKeyboard ? null : "queue";
}
