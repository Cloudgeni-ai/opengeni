import type { BrowserAction } from "@opengeni/contracts";
import { SCREENSHOT_CAPTURE_TIMEOUT_MS } from "./limits";

/** Captures tried, and the pause between them, to have a hidden tab draw
 * before input is sent to it, and the time all of them may take together
 * (see drawHiddenTabForInput). A never-drawn background tab on a busy host
 * answers its first capture in about 3 s and now and then in over 6 s, so
 * the attempts get as long together as one screenshot capture
 * (SCREENSHOT_CAPTURE_TIMEOUT_MS). */
export const HIDDEN_TAB_DRAW_ATTEMPTS = 3;

export const HIDDEN_TAB_DRAW_RETRY_MS = 100;

export const HIDDEN_TAB_DRAW_TIMEOUT_MS = SCREENSHOT_CAPTURE_TIMEOUT_MS;

/** Whether the document is shown now or ever was (Chromium records each
 * visibility change of a document in its performance timeline). */
export const DOCUMENT_SHOWN_EXPRESSION =
  'document.visibilityState === "visible" || performance.getEntriesByType("visibility-state").some((entry) => entry.name === "visible")';

/** Actions that send mouse, touch or key input to the page. */
export const PAGE_INPUT_ACTIONS: ReadonlySet<BrowserAction["type"]> = new Set([
  "click",
  "double_click",
  "hover",
  "fill",
  "type",
  "press",
  "select",
  "check",
  "scroll",
  "drag",
  "pointer",
  "clipboard",
]);

export const HIDDEN_TAB_NOT_DRAWN_MESSAGE =
  "This tab is hidden behind another tab and has not drawn its page, so the page would not receive the input. No input was sent. Activate the tab, then try again.";

export function sameScale(
  measured: { deviceScaleFactor: number },
  expected: { deviceScaleFactor: number },
): boolean {
  return Math.abs(measured.deviceScaleFactor - expected.deviceScaleFactor) < 0.01;
}

/** Resolves after the page has produced the next frame (two animation frames:
 * the first may already be in flight at the old size), or after 300 ms when
 * the page does not animate (hidden or throttled). */
export const NEXT_PRESENTED_FRAME_EXPRESSION = `new Promise((resolve) => {
  const done = () => resolve(true);
  setTimeout(done, 300);
  requestAnimationFrame(() => requestAnimationFrame(done));
})`;
